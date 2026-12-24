import { readFile, writeFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { CommandResult, DeployLogger } from "../types";
import { runCommand, runSecretCommand } from "./commandRunner";
import { ENV_KEY_RE } from "../core/envPolicy";
import { loadProjectEnvVars } from "./envLoader";

interface RenderServiceRecord {
  id: string;
  name: string;
  url?: string;
}

const STATE_FILE = ".ai-deploy-render.json";
const SAFE_REPO_URL = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\.git$/;
const SAFE_BRANCH = /^[A-Za-z0-9._\/-]{1,100}$/;

export async function deployWithRender(
  projectRoot: string,
  logger: DeployLogger,
  workspaceRoot?: string
): Promise<CommandResult> {
  try {
    const version = await runCommand(projectRoot, "render --version", logger, { optional: true });
    if (!version.success) {
      return {
        success: false,
        output:
          "Render CLI is not installed.\nInstall it, then run `render login`:\n  winget install Render.CLI\nDocs: https://render.com/docs/cli"
      };
    }

    const whoami = await runCommand(projectRoot, "render whoami -o json --confirm", logger, {
      optional: true
    });
    if (!whoami.success || looksLikeRenderAuthError(whoami.output)) {
      logger("[AI Deploy] Opening Render login in the AI Deploy terminal...");
      const login = await runCommand(projectRoot, "render login", logger);
      const again = await runCommand(projectRoot, "render whoami -o json --confirm", logger, {
        optional: true
      });
      if (!login.success || !again.success || looksLikeRenderAuthError(again.output)) {
        return {
          success: false,
          output: `Render is not logged in. In the AI Deploy terminal run:\n  render login\nthen deploy again.\n\n${login.output}\n${again.output}`
        };
      }
    }

    const probe = await runCommand(projectRoot, "render services -o json --confirm", logger, {
      optional: true,
      silent: true
    });
    if (!probe.success && /no workspace set/i.test(probe.output)) {
      return {
        success: false,
        output:
          "Render has no workspace selected. List them with `render workspaces`, then run `render workspace set <id>` and deploy again."
      };
    }

    const repoUrl = await getOriginUrl(projectRoot, logger);
    if (repoUrl && !SAFE_REPO_URL.test(repoUrl)) {
      return {
        success: false,
        output: "The git remote URL contains unexpected characters, so AI Deploy refuses to pass it to a command. Use a plain https://github.com/<owner>/<repo> remote."
      };
    }
    if (!repoUrl) {
      return {
        success: false,
        output:
          "Render deploys from GitHub. Push this app to GitHub, then run AI Deploy again.\n  git remote add origin https://github.com/<you>/<repo>.git\n  git push -u origin main\nAlso connect GitHub in the Render dashboard if the repo is private."
      };
    }

    const pkg = await readPackageJson(projectRoot);
    const serviceName = sanitizeName(pkg.name || basename(projectRoot));
    const rootDir = await getRootDirRelativeToGit(projectRoot, logger);
    const rawBranch = await getCurrentBranch(projectRoot, logger);
    const branch = SAFE_BRANCH.test(rawBranch) ? rawBranch : "main";
    const nest = isNestProject(pkg);
    const buildCommand = nest ? "npm install && npm run build" : "npm install";
    const startCommand = nest && pkg.scripts?.["start:prod"] ? "npm run start:prod" : "npm start";
    const { vars } = await loadProjectEnvVars(projectRoot, workspaceRoot);

    const existing = await findExistingService(projectRoot, serviceName, logger);
    if (existing) {
      logger(`[AI Deploy] Reusing Render service ${existing.name} (${existing.id})`);
      await syncEnvVars(projectRoot, existing.id, vars, logger);
      const deploy = await runCommand(
        projectRoot,
        `render deploys create ${existing.id} --wait --confirm -o json`,
        logger,
        { timeoutMs: 15 * 60 * 1000 }
      );
      const url = extractOnrenderUrl(deploy.output) ?? existing.url;
      if (url) {
        logger(`[AI Deploy] Render URL: ${url}`);
      }
      await persistState(projectRoot, { id: existing.id, name: existing.name, url });
      return {
        success: deploy.success,
        output: url ? `${deploy.output}\n\nLive URL: ${url}` : deploy.output
      };
    }

    const secretPairs = envPairs(vars);
    const args = [
      "render", "services", "create",
      "--name", serviceName,
      "--type", "web_service",
      "--repo", repoUrl,
      "--branch", branch,
      "--runtime", "node",
      "--build-command", buildCommand,
      "--start-command", startCommand,
      "--plan", "free",
      "-o", "json",
      "--confirm"
    ];
    if (rootDir) {
      args.push("--root-directory", rootDir);
    }
    for (const pair of secretPairs) {
      args.push("--env-var", pair);
    }

    logger(`[AI Deploy] Creating Render web service "${serviceName}" (free plan, ${secretPairs.length} env var(s); values hidden)`);
    const created = await runSecretCommand(
      projectRoot,
      args,
      secretPairs.map((pair) => pair.slice(pair.indexOf("=") + 1)),
      logger,
      { timeoutMs: 15 * 60 * 1000, label: `render services create --name ${serviceName} … (${secretPairs.length} env vars hidden)` }
    );
    if (!created.success) {
      return created;
    }

    const parsed = parseCreatedService(created.output, serviceName);
    const url = extractOnrenderUrl(created.output) ?? parsed?.url;
    if (parsed) {
      await persistState(projectRoot, { ...parsed, url });
    }
    if (url) {
      logger(`[AI Deploy] Render URL: ${url}`);
    }
    return {
      success: true,
      output: url ? `${created.output}\n\nLive URL: ${url}` : created.output
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, output: message };
  }
}

function looksLikeRenderAuthError(output: string): boolean {
  const text = output.toLowerCase();
  return (
    text.includes("not logged in") ||
    text.includes("please log in") ||
    text.includes("unauthenticated") ||
    text.includes("unauthorized") ||
    text.includes("no credentials")
  );
}

async function getOriginUrl(cwd: string, logger: DeployLogger): Promise<string | undefined> {
  const result = await runCommand(cwd, "git remote get-url origin", logger, {
    optional: true,
    silent: true
  });
  const url = result.output.trim().split(/\r?\n/).pop()?.trim();
  if (!result.success || !url) {
    return undefined;
  }
  return toHttpsGitUrl(url);
}

function toHttpsGitUrl(url: string): string {
  const ssh = url.match(/^git@github\.com:(.+?)(?:\.git)?$/);
  if (ssh) {
    return `https://github.com/${ssh[1]}.git`;
  }
  return url.replace(/\.git$/, "") + ".git";
}

async function getCurrentBranch(cwd: string, logger: DeployLogger): Promise<string> {
  const result = await runCommand(cwd, "git rev-parse --abbrev-ref HEAD", logger, {
    optional: true,
    silent: true
  });
  const branch = result.output.trim().split(/\r?\n/).pop()?.trim();
  return branch && branch !== "HEAD" ? branch : "main";
}

async function getRootDirRelativeToGit(cwd: string, logger: DeployLogger): Promise<string | undefined> {
  const result = await runCommand(cwd, "git rev-parse --show-toplevel", logger, {
    optional: true,
    silent: true
  });
  if (!result.success) {
    return undefined;
  }
  const gitRoot = result.output.trim().split(/\r?\n/).pop()?.trim();
  if (!gitRoot) {
    return undefined;
  }
  const rel = relative(gitRoot, cwd).replace(/\\/g, "/");
  if (!rel || rel === ".") {
    return undefined;
  }
  return rel;
}

async function findExistingService(
  cwd: string,
  name: string,
  logger: DeployLogger
): Promise<RenderServiceRecord | undefined> {
  const cached = await readState(cwd);
  if (cached?.id && cached.name === name) {
    return cached;
  }

  const listed = await runCommand(cwd, "render services -o json --confirm", logger, { optional: true });
  if (!listed.success) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(extractJson(listed.output) ?? listed.output) as unknown;
    const items = Array.isArray(parsed)
      ? parsed
      : ((parsed as { services?: unknown[]; items?: unknown[] }).services ??
        (parsed as { items?: unknown[] }).items ??
        []);
    for (const item of items) {
      const normalized = normalizeService(item as Record<string, unknown>);
      if (normalized?.name === name) {
        return normalized;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function normalizeService(item: Record<string, unknown>): RenderServiceRecord | undefined {
  const nested = (item.service ?? item) as Record<string, unknown>;
  const id = String(nested.id ?? item.id ?? "");
  const name = String(nested.name ?? item.name ?? "");
  if (!id || !name) {
    return undefined;
  }
  const details = (nested.serviceDetails ?? nested) as Record<string, unknown>;
  const url = typeof details.url === "string" ? details.url : undefined;
  return { id, name, url };
}

async function syncEnvVars(
  cwd: string,
  serviceId: string,
  env: Record<string, string>,
  logger: DeployLogger
): Promise<void> {
  const entries = Object.entries(env).filter(([key, value]) => shouldSyncEnvKey(key) && value.trim());
  if (entries.length === 0) {
    return;
  }
  logger(`[AI Deploy] Syncing ${entries.length} .env variable(s) to Render`);
  for (const [key, value] of entries) {
    if (!ENV_KEY_RE.test(key)) {
      logger("[AI Deploy] Skipping a variable with an invalid name.");
      continue;
    }
    await runSecretCommand(
      cwd,
      ["render", "env-vars", "set", `${key}=${value}`, "--service", serviceId, "--confirm"],
      [value],
      logger,
      { timeoutMs: 120_000, label: `render env-vars set ${key}=*** --service ${serviceId}` }
    );
  }
}

function envPairs(env: Record<string, string>): string[] {
  return Object.entries(env)
    .filter(([key, value]) => ENV_KEY_RE.test(key) && shouldSyncEnvKey(key) && value.trim())
    .map(([key, value]) => `${key}=${value}`);
}

function shouldSyncEnvKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  if (!upper || upper === "PORT" || upper === "NODE_ENV") {
    return false;
  }
  if (upper.startsWith("VERCEL_") || upper.startsWith("RAILWAY_") || upper.startsWith("FLY_")) {
    return false;
  }
  return true;
}

function parseCreatedService(output: string, fallbackName: string): RenderServiceRecord | undefined {
  try {
    const parsed = JSON.parse(extractJson(output) ?? output) as Record<string, unknown>;
    return normalizeService(parsed) ?? normalizeService((parsed.service as Record<string, unknown>) ?? {});
  } catch {
    const url = extractOnrenderUrl(output);
    if (!url) {
      return undefined;
    }
    return { id: fallbackName, name: fallbackName, url };
  }
}

function extractJson(output: string): string | undefined {
  const start = output.indexOf("{");
  const arrayStart = output.indexOf("[");
  if (start === -1 && arrayStart === -1) {
    return undefined;
  }
  const from = start === -1 ? arrayStart : arrayStart === -1 ? start : Math.min(start, arrayStart);
  return output.slice(from).trim();
}

function extractOnrenderUrl(output: string): string | undefined {
  const match = output.match(/https?:\/\/[a-zA-Z0-9.-]+\.onrender\.com[^\s"'<>)\]]*/);
  return match?.[0]?.replace(/[.,;]+$/, "");
}

async function persistState(projectRoot: string, record: RenderServiceRecord): Promise<void> {
  try {
    await writeFile(join(projectRoot, STATE_FILE), JSON.stringify(record, null, 2), "utf8");
  } catch {
    // ignore cache write failures
  }
}

async function readState(projectRoot: string): Promise<RenderServiceRecord | undefined> {
  try {
    const raw = await readFile(join(projectRoot, STATE_FILE), "utf8");
    const parsed = JSON.parse(raw) as RenderServiceRecord;
    if (parsed.id && parsed.name) {
      return parsed;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function readPackageJson(cwd: string): Promise<{
  name?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}> {
  try {
    return JSON.parse(await readFile(join(cwd, "package.json"), "utf8")) as {
      name?: string;
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
  } catch {
    return {};
  }
}

function isNestProject(pkg: {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}): boolean {
  return Boolean(pkg.dependencies?.["@nestjs/core"] || pkg.devDependencies?.["@nestjs/core"]);
}

function sanitizeName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/@[^/]+\//g, "")
      .replace(/[^a-z0-9-]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "ai-deploy-api"
  );
}

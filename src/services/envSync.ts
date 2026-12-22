import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { DeployLogger } from "../types";
import { ENV_KEY_RE, selectFrontendEnv } from "../core/envPolicy";
import { NodeExecutor } from "../core/exec";
import { formatEnvKeySummary, isSensitiveEnvKey, loadProjectEnvVars } from "./envLoader";

const execAsync = promisify(exec);

function subprocessEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NO_COLOR: "1",
    FORCE_COLOR: "0"
  };
}

export async function syncDotenvForDeploy(
  deployRoot: string,
  target: "railway" | "vercel" | "fly" | "render" | "tunnel",
  logger: DeployLogger,
  workspaceRoot?: string
): Promise<void> {
  const { vars, sources } = await loadProjectEnvVars(deployRoot, workspaceRoot);

  if (sources.length === 0) {
    logger("[AI Deploy] No .env file found — skipping environment sync");
    return;
  }

  logger(`[AI Deploy] Loaded .env from: ${sources.join(", ")}`);
  logger(`[AI Deploy] Variables found: ${formatEnvKeySummary(vars)}`);

  if (Object.keys(vars).length === 0) {
    logger("[AI Deploy] .env files are empty — skipping environment sync");
    return;
  }

  if (target === "railway") {
    await syncEnvToRailway(deployRoot, vars, logger);
    return;
  }
  if (target === "render") {
    logger("[AI Deploy] Render environment is synced during service create / update.");
    return;
  }
  if (target === "fly" || target === "tunnel") {
    logger("[AI Deploy] Skipping remote env sync for this target (local .env / Fly secrets handled separately).");
    return;
  }
  // Frontend host: never forward backend secrets. Only this project's own env files are considered.
  const own = await loadProjectEnvVars(deployRoot);
  const serverSide = await usesServerSideFramework(deployRoot);
  const selection = selectFrontendEnv(own.vars, serverSide);
  for (const w of selection.withheld) {
    logger(`[AI Deploy] Not sending ${w.key} to Vercel: ${w.reason}.`);
  }
  await syncEnvToVercel(deployRoot, selection.send, logger);
}

async function usesServerSideFramework(root: string): Promise<boolean> {
  try {
    const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    return Boolean(deps.next || deps.nuxt);
  } catch {
    return false;
  }
}

async function syncEnvToRailway(
  projectRoot: string,
  vars: Record<string, string>,
  logger: DeployLogger
): Promise<void> {
  const cli = await resolveRailwayCli(projectRoot);
  let synced = 0;

  for (const [key, value] of Object.entries(vars)) {
    if (!value.trim()) {
      continue;
    }

    if (!ENV_KEY_RE.test(key)) {
      logger(`[AI Deploy] Skipping variable with an invalid name.`);
      continue;
    }
    const label = isSensitiveEnvKey(key) ? `${key}=***` : `${key}=${value}`;
    logger(`[AI Deploy] Setting Railway variable: ${label}`);

    const ok = await setRailwayVariable(projectRoot, cli, key, value);
    if (ok) {
      synced += 1;
    } else {
      logger(`[AI Deploy] Warning: could not set Railway variable ${key}`);
    }
  }

  logger(`[AI Deploy] Synced ${synced}/${Object.keys(vars).length} variables to Railway`);
}

async function setRailwayVariable(
  projectRoot: string,
  cli: { command: string; baseArgs: string[] },
  key: string,
  value: string
): Promise<boolean> {
  return new Promise((resolve) => {
    const args = [...cli.baseArgs, "variable", "set", key, "--stdin", "--skip-deploys"];
    const child = spawn(cli.command, args, {
      cwd: projectRoot,
      shell: process.platform === "win32",
      env: subprocessEnv(),
      stdio: ["pipe", "pipe", "pipe"]
    });

    let stderr = "";
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });

    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));

    child.stdin.write(value);
    child.stdin.end();
  });
}

export async function syncEnvToVercel(
  projectRoot: string,
  vars: Record<string, string>,
  logger: DeployLogger
): Promise<void> {
  const cli = await resolveVercelCli(projectRoot);
  let synced = 0;

  for (const [key, value] of Object.entries(vars)) {
    if (!value.trim() || !ENV_KEY_RE.test(key)) {
      continue;
    }

    const label = isSensitiveEnvKey(key) ? `${key}=***` : `${key}=${value}`;
    logger(`[AI Deploy] Setting Vercel variable: ${label}`);

    for (const environment of ["production", "preview"] as const) {
      if (await setVercelVariable(projectRoot, cli, key, value, environment)) {
        synced += 1;
      }
    }
  }

  logger(`[AI Deploy] Synced Vercel variables (${synced} sets across production/preview)`);
}

/** The value travels on STDIN — never on the command line and never through a shell. */
async function setVercelVariable(
  projectRoot: string,
  cli: { command: string; baseArgs: string[] },
  key: string,
  value: string,
  environment: "production" | "preview"
): Promise<boolean> {
  const result = await new NodeExecutor().run(
    [cli.command, ...cli.baseArgs, "env", "add", key, environment, "--force", "--yes"],
    { cwd: projectRoot, input: value, timeoutMs: 120_000 }
  );
  return result.success;
}

async function resolveRailwayCli(
  projectRoot: string
): Promise<{ command: string; baseArgs: string[] }> {
  try {
    await execAsync("railway --version", { cwd: projectRoot });
    return { command: "railway", baseArgs: [] };
  } catch {
    return { command: "npx", baseArgs: ["-y", "@railway/cli"] };
  }
}

async function resolveVercelCli(
  projectRoot: string
): Promise<{ command: string; baseArgs: string[] }> {
  try {
    await execAsync("vercel --version", { cwd: projectRoot });
    return { command: "vercel", baseArgs: [] };
  } catch {
    return { command: "npx", baseArgs: ["-y", "vercel"] };
  }
}

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CommandExecutor } from "../../core/exec";
import { Redactor } from "../../core/redact";
import { AuthResult, DeployContext, DeployHandle, DeployProvider, DeployStatus, ProviderConfig } from "../types";
import { classifyRenderStatus, RenderApi, RenderApiError } from "./api";

const SAFE_REPO_URL = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\.git$/;
const SAFE_BRANCH = /^[A-Za-z0-9._/-]{1,100}$/;
const STATE_FILE = ".ai-deploy-render.json";

export interface RenderProviderOptions {
  api: RenderApi;
  exec: CommandExecutor;
  redactor: Redactor;
  pollIntervalMs?: number;
  deployTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Render via its REST API. Env values never appear on a command line, in a terminal, or in a log. */
export class RenderProvider implements DeployProvider {
  readonly id = "render" as const;
  private ownerId?: string;

  constructor(private readonly o: RenderProviderOptions) {}

  async verifyAuth(): Promise<AuthResult> {
    try {
      const owner = await this.o.api.firstOwner();
      this.ownerId = owner.id;
      return { ok: true, account: owner.name, detail: `Authenticated to Render workspace “${owner.name}”.` };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  async configure(ctx: DeployContext): Promise<ProviderConfig> {
    const pkg = await readPkg(ctx.root);
    const serviceName = sanitizeName(pkg.name || path.basename(ctx.root));
    const nest = Boolean(pkg.dependencies?.["@nestjs/core"] || pkg.devDependencies?.["@nestjs/core"]);
    const buildCommand = nest ? "npm install && npm run build" : "npm install";
    const startCommand = nest && pkg.scripts?.["start:prod"] ? "npm run start:prod" : "npm start";
    const envEntries = Object.entries(ctx.env).filter(([k, v]) => shouldSyncEnvKey(k) && v.trim());
    this.o.redactor.addEnv(ctx.env);

    if (!this.ownerId) {
      this.ownerId = (await this.o.api.firstOwner()).id;
    }

    let existing = await this.o.api.findServiceByName(serviceName);
    if (!existing) {
      const cached = await readState(ctx.root);
      if (cached && cached.name === serviceName) {
        existing = await this.o.api.getService(cached.id).catch(() => undefined);
      }
    }

    if (existing) {
      ctx.logger(`[AI Deploy] Reusing Render service ${existing.name} (${existing.id})`);
      for (const [key, value] of envEntries) {
        await this.o.api.setEnvVar(existing.id, key, value);
      }
      if (envEntries.length > 0) {
        ctx.logger(`[AI Deploy] Updated ${envEntries.length} environment variable(s) on Render (names only: ${envEntries.map(([k]) => k).join(", ")})`);
      }
      await writeState(ctx.root, { id: existing.id, name: existing.name });
      return { serviceId: existing.id, serviceName, ownerId: this.ownerId, created: false, url: existing.url };
    }

    const git = await this.gitInfo(ctx.root);
    if ("error" in git) {
      throw new Error(git.error);
    }
    ctx.logger(`[AI Deploy] Creating Render web service "${serviceName}" (free plan) with ${envEntries.length} environment variable(s)`);
    const { service, deployId } = await this.o.api.createService({
      name: serviceName,
      ownerId: this.ownerId,
      repo: git.repoUrl,
      branch: git.branch,
      rootDir: git.rootDir,
      buildCommand,
      startCommand,
      envVars: envEntries.map(([key, value]) => ({ key, value }))
    });
    await writeState(ctx.root, { id: service.id, name: service.name });
    // Creating a service already starts the first deploy; deploy() will follow it instead of starting a second.
    return { serviceId: service.id, serviceName, ownerId: this.ownerId, created: true, initialDeployId: deployId, url: service.url };
  }

  async deploy(ctx: DeployContext, config: ProviderConfig): Promise<DeployHandle & { status: DeployStatus }> {
    const serviceId = String(config.serviceId);
    let deployId = typeof config.initialDeployId === "string" && config.initialDeployId ? config.initialDeployId : undefined;
    if (!deployId) {
      deployId = (await this.o.api.triggerDeploy(serviceId)).id;
    }
    ctx.logger(`[AI Deploy] Render deploy ${deployId} started; waiting for it to finish…`);
    const handle: DeployHandle = { serviceId, deployId, ownerId: config.ownerId };
    const sleep = this.o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const deadline = Date.now() + (this.o.deployTimeoutMs ?? 15 * 60 * 1000);
    let last = "";
    let status: DeployStatus = { state: "queued" };
    while (Date.now() < deadline) {
      status = await this.status(handle);
      if (status.raw !== last) {
        last = status.raw ?? "";
        ctx.logger(`[AI Deploy] Render deploy status: ${last}`);
      }
      if (status.state === "live" || status.state === "failed" || status.state === "canceled") {
        break;
      }
      await sleep(this.o.pollIntervalMs ?? 5000);
    }
    if (status.state !== "live" && status.state !== "failed" && status.state !== "canceled") {
      status = { state: "failed", raw: status.raw, detail: `Timed out waiting for the Render deploy (last status: ${status.raw ?? "unknown"}).` };
    }
    if (status.state === "failed" && typeof config.ownerId === "string") {
      status.logs = await this.o.api.buildLogs(config.ownerId, serviceId);
    }
    return { ...handle, status };
  }

  async status(handle: DeployHandle): Promise<DeployStatus> {
    const d = handle.deployId ? await this.o.api.getDeploy(handle.serviceId, handle.deployId) : await this.o.api.latestDeploy(handle.serviceId);
    if (!d) {
      return { state: "unknown", detail: "No deploys found." };
    }
    return { state: classifyRenderStatus(d.status), raw: d.status };
  }

  async url(handle: DeployHandle): Promise<string | undefined> {
    return (await this.o.api.getService(handle.serviceId)).url;
  }

  private async gitInfo(cwd: string): Promise<{ repoUrl: string; branch: string; rootDir?: string } | { error: string }> {
    const run = async (argv: string[]): Promise<string | undefined> => {
      const r = await this.o.exec.run(argv, { cwd, timeoutMs: 15_000 });
      return r.success ? r.output.trim().split(/\r?\n/).pop()?.trim() : undefined;
    };
    const origin = await run(["git", "remote", "get-url", "origin"]);
    if (!origin) {
      return { error: "Render deploys from GitHub. Push this app to GitHub (git remote add origin …; git push -u origin main), then run AI Deploy again." };
    }
    const repoUrl = toHttpsGitUrl(origin);
    if (!SAFE_REPO_URL.test(repoUrl)) {
      return { error: "The git remote URL contains unexpected characters; use a plain https://github.com/<owner>/<repo> remote." };
    }
    const rawBranch = (await run(["git", "rev-parse", "--abbrev-ref", "HEAD"])) ?? "main";
    const branch = rawBranch !== "HEAD" && SAFE_BRANCH.test(rawBranch) ? rawBranch : "main";
    const top = await run(["git", "rev-parse", "--show-toplevel"]);
    const rel = top ? path.relative(top, cwd).replace(/\\/g, "/") : "";
    return { repoUrl, branch, rootDir: rel && rel !== "." ? rel : undefined };
  }
}

export function toHttpsGitUrl(url: string): string {
  const ssh = url.match(/^git@github\.com:(.+?)(?:\.git)?$/);
  if (ssh) return `https://github.com/${ssh[1]}.git`;
  return url.replace(/\.git$/, "") + ".git";
}

export function shouldSyncEnvKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  if (!upper || upper === "PORT" || upper === "NODE_ENV") return false;
  return !(upper.startsWith("VERCEL_") || upper.startsWith("RAILWAY_") || upper.startsWith("FLY_"));
}

export function sanitizeName(name: string): string {
  return (
    name.toLowerCase().replace(/@[^/]+\//g, "").replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "ai-deploy-api"
  );
}

interface Pkg { name?: string; scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
async function readPkg(root: string): Promise<Pkg> {
  try {
    return JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8")) as Pkg;
  } catch {
    return {};
  }
}
async function writeState(root: string, s: { id: string; name: string }): Promise<void> {
  await fs.writeFile(path.join(root, STATE_FILE), JSON.stringify(s, null, 2), "utf8").catch(() => undefined);
}
async function readState(root: string): Promise<{ id: string; name: string } | undefined> {
  try {
    const p = JSON.parse(await fs.readFile(path.join(root, STATE_FILE), "utf8")) as { id?: string; name?: string };
    return p.id && p.name ? { id: p.id, name: p.name } : undefined;
  } catch {
    return undefined;
  }
}

export { RenderApiError };

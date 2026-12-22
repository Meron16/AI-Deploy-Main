import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CommandExecutor } from "../core/exec";
import { readPackageJson } from "../repair/projectFacts";
import { ProjectRequirements, ProviderId, ServiceKind } from "./types";

const DB_DEPS = ["pg", "mysql2", "mongoose", "typeorm", "sequelize", "prisma", "@prisma/client", "knex", "drizzle-orm", "@nestjs/typeorm", "@nestjs/mongoose"];
const WS_DEPS = ["socket.io", "ws", "@nestjs/websockets", "@nestjs/platform-socket.io", "uws", "sockjs"];
const WORKER_DEPS = ["bull", "bullmq", "agenda", "bee-queue", "node-cron", "@nestjs/bull", "@nestjs/schedule", "pg-boss"];

async function exists(p: string): Promise<boolean> {
  return fs.access(p).then(() => true, () => false);
}

export async function gatherRequirements(
  root: string,
  kind: ServiceKind,
  framework: string,
  executor: CommandExecutor,
  flags: { allowCardRequired: boolean; allowLocalTunnel: boolean }
): Promise<ProjectRequirements> {
  const pkg = await readPackageJson(root);
  const deps = Object.keys({ ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) });
  const has = (list: string[]): boolean => deps.some((d) => list.includes(d));

  const remote = await executor.run(["git", "remote", "get-url", "origin"], { cwd: root, timeoutMs: 15_000 });
  const existing: ProviderId[] = [];
  if (await exists(path.join(root, ".ai-deploy-render.json"))) existing.push("render");
  if (await exists(path.join(root, "fly.toml"))) existing.push("fly");
  if ((await exists(path.join(root, "railway.json"))) || (await exists(path.join(root, "railway.toml")))) existing.push("railway");
  if (await exists(path.join(root, ".vercel", "project.json"))) existing.push("vercel");

  return {
    kind,
    framework,
    needsWebsockets: has(WS_DEPS),
    needsPersistentDisk: false,
    needsBackgroundWorker: has(WORKER_DEPS),
    needsDatabase: has(DB_DEPS),
    hasGitRemote: remote.success && remote.output.trim().length > 0,
    existing,
    ...flags
  };
}

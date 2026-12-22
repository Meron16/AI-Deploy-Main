import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ProjectFacts } from "./types";

export interface PackageJson {
  name?: string;
  main?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  engines?: Record<string, string>;
  workspaces?: unknown;
}

export async function readPackageJson(root: string): Promise<PackageJson | undefined> {
  try {
    return JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8")) as PackageJson;
  } catch {
    return undefined;
  }
}

export async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function detectPackageManager(root: string): Promise<ProjectFacts["packageManager"]> {
  let dir = path.resolve(root);
  for (let i = 0; i < 4; i += 1) {
    if (await exists(path.join(dir, "pnpm-lock.yaml"))) {
      return "pnpm";
    }
    if (await exists(path.join(dir, "yarn.lock"))) {
      return "yarn";
    }
    if (await exists(path.join(dir, "package-lock.json"))) {
      return "npm";
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return "npm";
}

export function detectFramework(pkg: PackageJson | undefined): string {
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  if (deps["@nestjs/core"]) return "nestjs";
  if (deps.next) return "next.js";
  if (deps.nuxt) return "nuxt";
  if (deps.vite && deps.react) return "vite+react";
  if (deps.vite) return "vite";
  if (deps["react-scripts"]) return "create-react-app";
  if (deps.fastify) return "fastify";
  if (deps.express) return "express";
  return "node.js";
}

export async function readProjectFacts(root: string): Promise<ProjectFacts> {
  const pkg = await readPackageJson(root);
  return {
    framework: detectFramework(pkg),
    packageManager: await detectPackageManager(root),
    nodeVersion: process.version,
    scripts: pkg?.scripts ?? {},
    dependencies: Object.keys({ ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) })
  };
}

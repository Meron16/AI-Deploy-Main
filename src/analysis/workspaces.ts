import * as fs from "node:fs/promises";
import * as path from "node:path";
import { indexRepository } from "./repoIndex";
import { classifyService, ServiceClassification } from "./serviceKind";

/**
 * Monorepo / workspace resolution: npm/yarn `workspaces`, pnpm-workspace.yaml, lerna.json,
 * with turbo.json / nx.json recognised as orchestrators. Each package is classified with
 * classifyService so the deployer gets per-service roots instead of guessing by folder name.
 */

export type WorkspaceTool = "npm" | "yarn" | "pnpm" | "lerna" | "none";

export interface WorkspacePackage {
  name: string;
  /** Absolute directory. */
  dir: string;
  /** POSIX path relative to the repo root. */
  relDir: string;
  scripts: Record<string, string>;
  classification: ServiceClassification;
}

export interface WorkspaceInfo {
  root: string;
  tool: WorkspaceTool;
  orchestrators: Array<"turbo" | "nx">;
  patterns: string[];
  packages: WorkspacePackage[];
  /** Best deployable backend / frontend, chosen from classification evidence (not folder names). */
  backend?: WorkspacePackage;
  frontend?: WorkspacePackage;
  /** Packages that look like shared libraries (neither deployable service). */
  libraries: WorkspacePackage[];
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

async function exists(p: string): Promise<boolean> {
  return fs.access(p).then(() => true, () => false);
}

/** Minimal YAML reader for pnpm-workspace.yaml: only the `packages:` string list. */
export function parsePnpmWorkspaceYaml(text: string): string[] {
  const patterns: string[] = [];
  let inPackages = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "");
    if (/^\S/.test(line)) {
      inPackages = /^packages\s*:/.test(line);
      const inline = /^packages\s*:\s*\[(.*)\]/.exec(line);
      if (inline) {
        patterns.push(...inline[1].split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean));
        inPackages = false;
      }
      continue;
    }
    if (inPackages) {
      const m = /^\s*-\s*(.+?)\s*$/.exec(line);
      if (m) patterns.push(m[1].replace(/^["']|["']$/g, ""));
    }
  }
  return patterns;
}

function globToRegExp(pattern: string): RegExp {
  const p = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
  const re = p
    .split("/")
    .map((seg) => (seg === "**" ? "(?:[^/]+/)*[^/]+" : seg.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")))
    .join("/");
  return new RegExp(`^${re}$`);
}

async function listDirs(root: string, depth: number): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string, d: number): Promise<void> => {
    if (d > depth) return;
    let entries;
    try {
      entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === "node_modules" || e.name.startsWith(".")) continue;
      const child = rel ? `${rel}/${e.name}` : e.name;
      out.push(child);
      await walk(child, d + 1);
    }
  };
  await walk("", 1);
  return out;
}

export async function expandWorkspacePatterns(root: string, patterns: string[]): Promise<string[]> {
  const include = patterns.filter((p) => !p.startsWith("!")).map(globToRegExp);
  const exclude = patterns.filter((p) => p.startsWith("!")).map((p) => globToRegExp(p.slice(1)));
  const maxDepth = Math.max(1, ...patterns.map((p) => p.split("/").length));
  const dirs = await listDirs(root, patterns.some((p) => p.includes("**")) ? 4 : maxDepth);
  const matched: string[] = [];
  for (const d of dirs) {
    if (include.some((r) => r.test(d)) && !exclude.some((r) => r.test(d)) && (await exists(path.join(root, d, "package.json")))) {
      matched.push(d);
    }
  }
  return matched.sort();
}

export async function resolveWorkspaces(root: string): Promise<WorkspaceInfo> {
  const absRoot = path.resolve(root);
  const pkg = await readJson<{ workspaces?: string[] | { packages?: string[] } }>(path.join(absRoot, "package.json"));
  let patterns: string[] = [];
  let tool: WorkspaceTool = "none";

  if (await exists(path.join(absRoot, "pnpm-workspace.yaml"))) {
    patterns = parsePnpmWorkspaceYaml(await fs.readFile(path.join(absRoot, "pnpm-workspace.yaml"), "utf8"));
    tool = "pnpm";
  } else if (pkg?.workspaces) {
    patterns = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces.packages ?? [];
    tool = (await exists(path.join(absRoot, "yarn.lock"))) ? "yarn" : "npm";
  } else {
    const lerna = await readJson<{ packages?: string[] }>(path.join(absRoot, "lerna.json"));
    if (lerna?.packages) {
      patterns = lerna.packages;
      tool = "lerna";
    }
  }
  const orchestrators: WorkspaceInfo["orchestrators"] = [];
  if (await exists(path.join(absRoot, "turbo.json"))) orchestrators.push("turbo");
  if (await exists(path.join(absRoot, "nx.json"))) orchestrators.push("nx");

  const packages: WorkspacePackage[] = [];
  for (const rel of await expandWorkspacePatterns(absRoot, patterns)) {
    const dir = path.join(absRoot, rel);
    const p = await readJson<{ name?: string; scripts?: Record<string, string> }>(path.join(dir, "package.json"));
    const classification = await classifyService(dir, await indexRepository(dir));
    packages.push({ name: p?.name ?? rel, dir, relDir: rel, scripts: p?.scripts ?? {}, classification });
  }

  const rank = (c: ServiceClassification): number => ({ high: 3, medium: 2, low: 1 })[c.confidence];
  const best = (kind: string): WorkspacePackage | undefined =>
    packages
      .filter((p) => p.classification.kind === kind && (p.scripts.start || p.scripts.build || p.scripts.dev))
      .sort((a, b) => rank(b.classification) - rank(a.classification) || a.relDir.localeCompare(b.relDir))[0];
  const backend = best("backend");
  const frontend = best("frontend") ?? best("fullstack");
  const libraries = packages.filter((p) => p !== backend && p !== frontend && (p.classification.kind === "unknown" || !p.scripts.start));
  return { root: absRoot, tool, orchestrators, patterns, packages, backend, frontend, libraries };
}

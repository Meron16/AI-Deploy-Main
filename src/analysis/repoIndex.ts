import * as fs from "node:fs/promises";
import * as path from "node:path";

/**
 * Lightweight repository index: import graph, importers (reverse deps), env-var usage,
 * server listen calls, entry points, Prisma models. Bounded so very large repos stay cheap.
 */

export interface ImportRef {
  spec: string;
  /** Repo-relative path when the specifier resolves to a local file. */
  resolved?: string;
  /** Set when the specifier is another workspace package of the same monorepo (not an npm dependency). */
  workspacePackage?: string;
}

export interface IndexedFile {
  path: string;
  size: number;
  imports: ImportRef[];
}

export interface ListenCall {
  file: string;
  line: number;
  arg: string;
  literalPort: boolean;
}

export interface RepoIndex {
  root: string;
  files: Map<string, IndexedFile>;
  importers: Map<string, Set<string>>;
  envUsage: Map<string, Set<string>>;
  listenCalls: ListenCall[];
  entryPoints: string[];
  prismaModels: string[];
  routeCount: number;
  truncated: boolean;
  /** Workspace packages this service imports (name → importing files). */
  workspaceDeps: Map<string, Set<string>>;
}

const SOURCE_EXT = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".svelte"];
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "out", ".next", ".nuxt", ".svelte-kit", "coverage", ".turbo", ".cache", ".ai-deploy", ".vercel", ".output"]);
const MAX_FILES = 5000;
const MAX_FILE_BYTES = 512 * 1024;

const IMPORT_RES = [
  /\bimport\s+(?:type\s+)?(?:[\w*{}\s,$]+?\s+from\s+)?["']([^"']+)["']/g,
  /\bexport\s+(?:type\s+)?[\w*{}\s,$]+?\s+from\s+["']([^"']+)["']/g,
  /\brequire\(\s*["']([^"']+)["']\s*\)/g,
  /\bimport\(\s*["']([^"']+)["']\s*\)/g
];
const ENV_RES = [
  /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /process\.env\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]/g,
  /import\.meta\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /\.get(?:OrThrow)?(?:<[^>()]*>)?\(\s*["']([A-Z][A-Z0-9_]{2,})["']/g
];
const ROUTE_RE = /\b(?:app|router|server|fastify)\.(get|post|put|patch|delete|all|use)\(\s*["'`]/g;
const NEST_ROUTE_RE = /@(Get|Post|Put|Patch|Delete)\(/g;
const NODE_ENV_NOISE = new Set(["NODE_ENV", "MODE", "DEV", "PROD", "SSR", "BASE_URL"]);

async function walk(root: string, dir: string, out: string[], state: { truncated: boolean }): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_FILES) {
      state.truncated = true;
      return;
    }
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
        await walk(root, path.join(dir, entry.name), out, state);
      }
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (SOURCE_EXT.includes(ext) || entry.name === "schema.prisma") {
        out.push(path.relative(root, path.join(dir, entry.name)).replace(/\\/g, "/"));
      }
    }
  }
}

function resolveLocal(fromFile: string, spec: string, known: Set<string>): string | undefined {
  let base: string;
  if (spec.startsWith(".")) {
    base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  } else if (spec.startsWith("@/") || spec.startsWith("~/")) {
    base = path.posix.join("src", spec.slice(2));
  } else {
    return undefined;
  }
  const stem = base.replace(/\.(m|c)?jsx?$/, "");
  const candidates = [base, ...SOURCE_EXT.map((e) => base + e), ...SOURCE_EXT.map((e) => `${stem}${e}`), ...SOURCE_EXT.map((e) => `${base}/index${e}`)];
  return candidates.find((c) => known.has(c));
}

export async function indexRepository(root: string, options: { workspacePackageNames?: string[] } = {}): Promise<RepoIndex> {
  const wsNames = options.workspacePackageNames ?? [];
  const state = { truncated: false };
  const paths: string[] = [];
  await walk(root, root, paths, state);
  const known = new Set(paths);

  const index: RepoIndex = {
    root,
    files: new Map(),
    importers: new Map(),
    envUsage: new Map(),
    listenCalls: [],
    entryPoints: [],
    prismaModels: [],
    routeCount: 0,
    truncated: state.truncated,
    workspaceDeps: new Map()
  };

  for (const rel of paths) {
    let text: string;
    let size = 0;
    try {
      const stat = await fs.stat(path.join(root, rel));
      size = stat.size;
      if (size > MAX_FILE_BYTES) {
        continue;
      }
      text = await fs.readFile(path.join(root, rel), "utf8");
    } catch {
      continue;
    }

    if (rel.endsWith("schema.prisma")) {
      for (const m of text.matchAll(/^\s*model\s+(\w+)\s*\{/gm)) {
        index.prismaModels.push(m[1]);
      }
      continue;
    }

    const imports: ImportRef[] = [];
    const seen = new Set<string>();
    for (const re of IMPORT_RES) {
      for (const m of text.matchAll(re)) {
        const spec = m[1];
        if (seen.has(spec)) {
          continue;
        }
        seen.add(spec);
        const resolved = resolveLocal(rel, spec, known);
        const ws = resolved ? undefined : wsNames.find((n) => spec === n || spec.startsWith(`${n}/`));
        imports.push({ spec, resolved, ...(ws ? { workspacePackage: ws } : {}) });
        if (ws) {
          const set = index.workspaceDeps.get(ws) ?? new Set<string>();
          set.add(rel);
          index.workspaceDeps.set(ws, set);
        }
        if (resolved) {
          const set = index.importers.get(resolved) ?? new Set<string>();
          set.add(rel);
          index.importers.set(resolved, set);
        }
      }
    }
    index.files.set(rel, { path: rel, size, imports });

    for (const re of ENV_RES) {
      for (const m of text.matchAll(re)) {
        if (NODE_ENV_NOISE.has(m[1])) {
          continue;
        }
        const set = index.envUsage.get(m[1]) ?? new Set<string>();
        set.add(rel);
        index.envUsage.set(m[1], set);
      }
    }

    text.split(/\r?\n/).forEach((line, i) => {
      const m = /\.listen\(\s*([^,)\n]*)/.exec(line);
      if (m && !/^\s*(\/\/|\*)/.test(line)) {
        const arg = m[1].trim();
        index.listenCalls.push({ file: rel, line: i + 1, arg, literalPort: /^\d{2,5}$/.test(arg) });
      }
    });
    index.routeCount += (text.match(ROUTE_RE) ?? []).length + (text.match(NEST_ROUTE_RE) ?? []).length;
  }

  index.entryPoints = await findEntryPoints(root, known);
  return index;
}

async function findEntryPoints(root: string, known: Set<string>): Promise<string[]> {
  const entries = new Set<string>();
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8")) as { main?: string; scripts?: Record<string, string> };
    if (pkg.main) {
      entries.add(pkg.main.replace(/^\.\//, ""));
    }
    const start = pkg.scripts?.start ?? "";
    const m = /node\s+(?:--[\w-]+\s+)*(\S+)/.exec(start);
    if (m) {
      entries.add(m[1].replace(/^\.\//, ""));
    }
  } catch {
    // no package.json at this root
  }
  for (const candidate of ["src/main.ts", "src/index.ts", "src/server.ts", "src/app.ts", "index.js", "server.js", "src/index.js", "src/main.tsx", "src/main.js", "app.js"]) {
    if (known.has(candidate)) {
      entries.add(candidate);
    }
  }
  return [...entries];
}

/** Files that (transitively, bounded) import `file` — blast radius of a change. */
export function dependentsOf(index: RepoIndex, file: string, depth = 1): string[] {
  const result = new Set<string>();
  let frontier = [file];
  for (let d = 0; d < depth; d += 1) {
    const next: string[] = [];
    for (const f of frontier) {
      for (const importer of index.importers.get(f) ?? []) {
        if (!result.has(importer) && importer !== file) {
          result.add(importer);
          next.push(importer);
        }
      }
    }
    frontier = next;
  }
  return [...result];
}

export function localDependenciesOf(index: RepoIndex, file: string): string[] {
  return (index.files.get(file)?.imports ?? []).map((i) => i.resolved).filter((r): r is string => Boolean(r));
}

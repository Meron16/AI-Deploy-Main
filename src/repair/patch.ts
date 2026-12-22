import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isSecretFile } from "../core/redact";
import { FileEdit, JsonValue } from "./types";
import { normalizeRel } from "./checkpoint";

export interface FileChange {
  file: string;
  before: string | null;
  after: string;
}

export interface DiffStats {
  added: number;
  removed: number;
}

export interface ReviewResult {
  ok: boolean;
  /** Hard rejections: the patch violates a safety rule and must not be applied. */
  violations: string[];
  /** Soft flags: patch is allowed but the user must approve it first. */
  needsApproval: string[];
  stats: DiffStats;
  files: string[];
}

export interface ReviewLimits {
  maxChangedLines: number;
  maxFiles: number;
}

export const DEFAULT_LIMITS: ReviewLimits = { maxChangedLines: 160, maxFiles: 6 };

const IGNORED_DIRS = /(^|\/)(node_modules|\.git|dist|build|out|\.next|\.nuxt|coverage|\.ai-deploy)(\/|$)/;
const TEST_FILE = /(^|\/)(__tests__|__mocks__|tests?|e2e|cypress)(\/|$)|\.(test|spec|e2e-spec)\.[cm]?[jt]sx?$/i;
const LOCKFILES = ["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "npm-shrinkwrap.json"];

/** Resolve a repo-relative path and make sure it cannot escape the project root. */
export function resolveInside(root: string, rel: string): string | undefined {
  if (!rel || path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) {
    return undefined;
  }
  const abs = path.resolve(root, rel);
  const relative = path.relative(path.resolve(root), abs);
  if (relative.startsWith("..") || path.isAbsolute(relative) || relative === "") {
    return undefined;
  }
  return abs;
}

export function lineDiffStats(before: string | null, after: string): DiffStats {
  const a = (before ?? "").split(/\r?\n/);
  const b = after.split(/\r?\n/);
  if (before === null) {
    return { added: b.length, removed: 0 };
  }
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start += 1;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  if (midA.length * midB.length > 4_000_000) {
    return { added: midB.length, removed: midA.length };
  }
  // LCS on the differing middle only.
  const dp: number[][] = Array.from({ length: midA.length + 1 }, () => new Array<number>(midB.length + 1).fill(0));
  for (let i = midA.length - 1; i >= 0; i -= 1) {
    for (let j = midB.length - 1; j >= 0; j -= 1) {
      dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const common = dp[0][0];
  return { added: midB.length - common, removed: midA.length - common };
}

/** Lines present in `after` but not in `before` (multiset difference) — what the patch ADDS. */
function addedLines(before: string | null, after: string): string[] {
  const counts = new Map<string, number>();
  for (const line of (before ?? "").split(/\r?\n/)) {
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  const added: string[] = [];
  for (const line of after.split(/\r?\n/)) {
    const n = counts.get(line) ?? 0;
    if (n > 0) {
      counts.set(line, n - 1);
    } else {
      added.push(line);
    }
  }
  return added;
}

function removedLines(before: string | null, after: string): string[] {
  return addedLines(after, before ?? "");
}

function detectIndent(text: string): string | number {
  const m = /^([ \t]+)"/m.exec(text);
  return m ? m[1] : 2;
}

/** Compute new file contents in memory. Throws with an actionable message on any problem. */
export async function planEdits(root: string, edits: FileEdit[]): Promise<FileChange[]> {
  const working = new Map<string, { before: string | null; after: string }>();

  const load = async (rel: string): Promise<{ before: string | null; after: string }> => {
    const key = normalizeRel(rel);
    const existing = working.get(key);
    if (existing) {
      return existing;
    }
    const abs = resolveInside(root, key);
    if (!abs) {
      throw new Error(`Path "${rel}" is outside the project or invalid.`);
    }
    let text: string | null = null;
    try {
      text = await fs.readFile(abs, "utf8");
    } catch {
      text = null;
    }
    const entry = { before: text, after: text ?? "" };
    working.set(key, entry);
    return entry;
  };

  for (const edit of edits) {
    const key = normalizeRel(edit.file);
    const entry = await load(key);

    if (edit.kind === "create") {
      if (entry.before !== null) {
        throw new Error(`Cannot create ${key}: it already exists. Use a targeted "replace" edit.`);
      }
      entry.after = edit.content;
    } else if (edit.kind === "append") {
      entry.after = `${entry.after}${entry.after && !entry.after.endsWith("\n") ? "\n" : ""}${edit.content}`;
    } else if (edit.kind === "replace") {
      if (entry.before === null) {
        throw new Error(`Cannot edit ${key}: file does not exist.`);
      }
      const crlf = entry.after.includes("\r\n");
      const search = crlf ? edit.search.replace(/\r?\n/g, "\r\n") : edit.search;
      const replacement = crlf ? edit.replace.replace(/\r?\n/g, "\r\n") : edit.replace;
      if (!search) {
        throw new Error(`Edit for ${key} has an empty search string.`);
      }
      const first = entry.after.indexOf(search);
      if (first === -1) {
        throw new Error(`Search text not found in ${key}. The edit must quote existing code exactly.`);
      }
      if (entry.after.indexOf(search, first + 1) !== -1) {
        throw new Error(`Search text is not unique in ${key}. Include more surrounding lines.`);
      }
      entry.after = entry.after.slice(0, first) + replacement + entry.after.slice(first + search.length);
    } else if (edit.kind === "json-set") {
      const text = entry.after || "{}";
      let data: JsonValue;
      try {
        data = JSON.parse(text) as JsonValue;
      } catch {
        throw new Error(`${key} is not valid JSON; cannot apply a structured edit.`);
      }
      let cursor = data as { [key: string]: JsonValue };
      edit.path.forEach((segment, index) => {
        if (["__proto__", "constructor", "prototype"].includes(segment)) {
          throw new Error("Invalid JSON path.");
        }
        if (index === edit.path.length - 1) {
          cursor[segment] = edit.value;
          return;
        }
        const next = cursor[segment];
        if (next === undefined || next === null || typeof next !== "object" || Array.isArray(next)) {
          cursor[segment] = {};
        }
        cursor = cursor[segment] as { [key: string]: JsonValue };
      });
      let serialized = JSON.stringify(data, null, detectIndent(text)) + (text.endsWith("\n") || !entry.before ? "\n" : "");
      if (text.includes("\r\n")) {
        serialized = serialized.replace(/\n/g, "\r\n");
      }
      entry.after = serialized;
    }
  }

  return [...working.entries()]
    .filter(([, v]) => v.before !== v.after)
    .map(([file, v]) => ({ file, before: v.before, after: v.after }));
}

const FORBIDDEN_ADDED: Array<[RegExp, string]> = [
  [/@ts-(ignore|nocheck|expect-error)/, "suppresses TypeScript errors instead of fixing them"],
  [/eslint-disable/, "disables lint rules instead of fixing the code"],
  [/\b(it|test|describe)\.(skip|todo)\b|\bx(it|describe)\(/, "disables tests"],
  [/rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED/, "disables TLS verification"],
  [/"(strict|noImplicitAny|strictNullChecks|noEmitOnError)"\s*:\s*(false|0)/, "weakens compiler strictness"],
  [/\|\|\s*true\b|;\s*exit\s+0\b/, "forces a command to report success"],
  [/--force\b.*--no-verify|--no-verify/, "bypasses verification"]
];

const SECURITY_REMOVALS = /\b(helmet|UseGuards|AuthGuard|authenticate|authorize|passport|csrf|csurf|rateLimit|rate-limit|bcrypt|argon2)\b/;
const SENSITIVE_PATH = /(^|\/)(auth|security|guards?|jwt|passport|crypto|middleware\/auth)/i;

export function reviewChanges(changes: FileChange[], limits: ReviewLimits = DEFAULT_LIMITS): ReviewResult {
  const violations: string[] = [];
  const needsApproval: string[] = [];
  const total: DiffStats = { added: 0, removed: 0 };

  if (changes.length > limits.maxFiles) {
    violations.push(`Patch touches ${changes.length} files (limit ${limits.maxFiles}); repairs must be minimal.`);
  }

  for (const change of changes) {
    const file = change.file;
    if (IGNORED_DIRS.test(file)) {
      violations.push(`${file}: build output / dependency / VCS directories must not be edited.`);
    }
    if (isSecretFile(file)) {
      violations.push(`${file}: secret/environment files must never be modified by a repair.`);
    }
    if (TEST_FILE.test(file) && change.before !== null) {
      violations.push(`${file}: existing tests must not be modified to get a build through.`);
    }
    if (LOCKFILES.includes(path.posix.basename(file)) && change.before !== null) {
      // Lockfile edits come only from the package manager, never from a hand patch.
      violations.push(`${file}: lockfiles are changed only by the package manager.`);
    }

    const stats = lineDiffStats(change.before, change.after);
    total.added += stats.added;
    total.removed += stats.removed;

    for (const line of addedLines(change.before, change.after)) {
      for (const [pattern, why] of FORBIDDEN_ADDED) {
        if (pattern.test(line)) {
          violations.push(`${file}: added line "${line.trim().slice(0, 80)}" ${why}.`);
        }
      }
    }
    for (const line of removedLines(change.before, change.after)) {
      if (SECURITY_REMOVALS.test(line) && !/^\s*(\/\/|\*|#)/.test(line)) {
        violations.push(`${file}: removes a security-related line "${line.trim().slice(0, 80)}".`);
      }
    }

    if (change.before !== null) {
      const beforeLines = change.before.split(/\r?\n/).length;
      if (beforeLines > 20 && stats.removed / beforeLines > 0.6) {
        violations.push(`${file}: rewrites ${Math.round((stats.removed / beforeLines) * 100)}% of the file; use a minimal targeted edit.`);
      }
      if (stats.removed > 30 && stats.removed > stats.added * 2) {
        violations.push(`${file}: deletes ${stats.removed} lines — repairs must not remove functionality.`);
      }
    }

    if (path.posix.basename(file) === "package.json" && change.before !== null) {
      try {
        const before = JSON.parse(change.before) as Record<string, Record<string, string> | undefined>;
        const after = JSON.parse(change.after) as Record<string, Record<string, string> | undefined>;
        for (const section of ["dependencies", "devDependencies", "peerDependencies"]) {
          for (const dep of Object.keys(before[section] ?? {})) {
            if (!(dep in (after[section] ?? {}))) {
              violations.push(`package.json: removes dependency "${dep}".`);
            }
          }
        }
        if (before.scripts?.test !== after.scripts?.test) {
          violations.push("package.json: the test script must not be modified.");
        }
        for (const [name, value] of Object.entries(after.scripts ?? {})) {
          if (name === "build" && before.scripts?.build !== value) {
            needsApproval.push("package.json: the build script is being changed.");
          }
        }
      } catch {
        violations.push("package.json: result is not valid JSON.");
      }
    }

    if (SENSITIVE_PATH.test(file)) {
      needsApproval.push(`${file}: touches authentication/security-related code.`);
    }
  }

  if (total.added + total.removed > limits.maxChangedLines) {
    violations.push(`Patch changes ${total.added + total.removed} lines (limit ${limits.maxChangedLines}); repairs must be minimal.`);
  }

  return { ok: violations.length === 0, violations: [...new Set(violations)], needsApproval: [...new Set(needsApproval)], stats: total, files: changes.map((c) => c.file) };
}

/** Write reviewed changes to disk. Caller must have created a checkpoint first. */
export async function writeChanges(root: string, changes: FileChange[]): Promise<void> {
  for (const change of changes) {
    const abs = resolveInside(root, change.file);
    if (!abs) {
      throw new Error(`Refusing to write outside project: ${change.file}`);
    }
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, change.after, "utf8");
  }
}

export function formatChange(change: FileChange, maxLines = 40): string {
  const stats = lineDiffStats(change.before, change.after);
  const beforeLines = new Set((change.before ?? "").split(/\r?\n/));
  const afterLines = new Set(change.after.split(/\r?\n/));
  const out = [`--- ${change.file} (+${stats.added} -${stats.removed})`];
  for (const line of (change.before ?? "").split(/\r?\n/)) {
    if (!afterLines.has(line)) {
      out.push(`- ${line}`);
    }
  }
  for (const line of change.after.split(/\r?\n/)) {
    if (!beforeLines.has(line)) {
      out.push(`+ ${line}`);
    }
  }
  return out.slice(0, maxLines).join("\n");
}

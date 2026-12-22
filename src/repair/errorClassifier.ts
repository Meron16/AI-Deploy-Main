import { createHash } from "node:crypto";
import { builtinModules } from "node:module";
import { stripAnsi } from "../core/exec";
import { DiagCategory, Diagnostic, Domain } from "./types";

const BUILTINS = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);

export function isBuiltinModule(spec: string): boolean {
  return BUILTINS.has(spec) || spec.startsWith("node:");
}

/** `lodash/get` -> `lodash`, `@scope/pkg/sub` -> `@scope/pkg`. Undefined for relative/alias/absolute. */
export function packageNameFromSpecifier(spec: string): string | undefined {
  if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("~") || spec.startsWith("@/") || /^[A-Za-z]:[\\/]/.test(spec)) {
    return undefined;
  }
  const parts = spec.split("/");
  const name = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  return /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) ? name : undefined;
}

function fingerprint(category: string, ...parts: Array<string | undefined>): string {
  const normalized = parts.map((p) => (p ?? "").replace(/\d+/g, "#").replace(/\s+/g, " ").trim().toLowerCase()).join("|");
  return createHash("sha1").update(`${category}|${normalized}`).digest("hex").slice(0, 12);
}

function domainFor(category: DiagCategory): Domain {
  switch (category) {
    case "typescript":
    case "bad-import":
    case "port-binding":
      return "source";
    case "missing-module":
    case "missing-types":
    case "peer-deps":
    case "lockfile-out-of-sync":
      return "dependency";
    case "prisma-not-generated":
    case "missing-env":
    case "node-engine":
    case "missing-script":
    case "wrong-root":
    case "missing-build-output":
    case "wrong-output-dir":
      return "config";
    case "auth":
    case "billing":
    case "oom":
    case "migration-failed":
      return "infrastructure";
    case "db-connection":
      return "external";
    default:
      return "unknown";
  }
}

const BLOCKERS: Partial<Record<DiagCategory, string>> = {
  auth: "A cloud/CLI login is required. AI Deploy never creates or guesses credentials — log in, then redeploy.",
  billing: "The provider requires a paid plan or payment method. AI Deploy will not incur charges without your explicit authorization.",
  "migration-failed": "A database migration failed. Migrations can be destructive, so AI Deploy will not modify the database automatically.",
  "db-connection": "The database is unreachable or rejected the credentials. Check DATABASE_URL (host, password, sslmode) — AI Deploy cannot invent credentials.",
  oom: "The build ran out of memory on the host. Use a larger build instance or reduce build memory; this is not a code defect.",
  "node-engine": "The Node.js version is incompatible with a dependency's engines requirement. Choose the Node version for the host (e.g. engines.node / NODE_VERSION)."
};

function make(
  category: DiagCategory,
  message: string,
  excerpt: string,
  extra: Partial<Diagnostic> = {},
  idParts: Array<string | undefined> = [extra.file, extra.code, message]
): Diagnostic {
  return {
    id: fingerprint(category, ...idParts),
    category,
    domain: domainFor(category),
    message: message.slice(0, 400),
    excerpt: excerpt.slice(0, 1200),
    blocker: BLOCKERS[category],
    ...extra
  };
}

function contextAround(lines: string[], index: number, span = 3): string {
  return lines.slice(Math.max(0, index - 1), index + span).join("\n");
}

const TS_PLAIN = /^(.+?)\((\d+),(\d+)\):\s+error\s+(TS\d+):\s+(.+)$/;
const TS_PRETTY = /^(.+?):(\d+):(\d+)\s+-\s+error\s+(TS\d+):\s+(.+)$/;

export function classifyOutput(rawOutput: string): Diagnostic[] {
  const output = stripAnsi(rawOutput);
  const lines = output.split(/\r?\n/);
  const found = new Map<string, Diagnostic>();
  const add = (diag: Diagnostic): void => {
    if (!found.has(diag.id)) {
      found.set(diag.id, diag);
    }
  };
  const lower = output.toLowerCase();

  lines.forEach((line, index) => {
    const trimmed = line.trim();
    const ts = TS_PLAIN.exec(trimmed) ?? TS_PRETTY.exec(trimmed);
    if (ts) {
      const [, file, lineNo, col, code, message] = ts;
      const base = { file: file.replace(/\\/g, "/"), line: Number(lineNo), column: Number(col), code };
      const missing = /Cannot find module '([^']+)'/.exec(message);
      const noDecl = /Could not find a declaration file for module '([^']+)'/.exec(message);
      const excerpt = contextAround(lines, index);
      if (code === "TS7016" && noDecl) {
        const pkg = packageNameFromSpecifier(noDecl[1]);
        if (pkg) {
          add(make("missing-types", message, excerpt, { ...base, module: pkg }, [pkg]));
          return;
        }
      }
      if (missing) {
        const spec = missing[1];
        const pkg = packageNameFromSpecifier(spec);
        if (isBuiltinModule(spec)) {
          add(make("missing-types", message, excerpt, { ...base, module: "node" }, ["node-types"]));
        } else if (pkg) {
          add(make("missing-module", message, excerpt, { ...base, module: pkg }, [pkg]));
        } else {
          add(make("bad-import", message, excerpt, base, [base.file, spec]));
        }
        return;
      }
      add(make("typescript", message, excerpt, base, [base.file, code, message]));
      return;
    }

    const nodeMissing = /Cannot find module '([^']+)'/.exec(trimmed) ?? /Cannot find package '([^']+)' imported from/.exec(trimmed);
    if (nodeMissing && !TS_PLAIN.test(trimmed) && !TS_PRETTY.test(trimmed)) {
      const spec = nodeMissing[1];
      const pkg = packageNameFromSpecifier(spec);
      if (/(^|[\\/])(dist|build|out)[\\/]/.test(spec) || (/^([A-Za-z]:)?[\\/]/.test(spec) && /main|index|server|app/.test(spec))) {
        add(make("missing-build-output", trimmed, contextAround(lines, index), { file: spec }, [spec.replace(/^.*[\\/](dist|build|out)[\\/]/, "$1/")]));
      } else if (pkg && !isBuiltinModule(spec)) {
        add(make("missing-module", trimmed, contextAround(lines, index), { module: pkg }, [pkg]));
      } else if (!pkg) {
        add(make("bad-import", trimmed, contextAround(lines, index), { file: spec }, [spec]));
      }
      return;
    }

    const bundler =
      /Rollup failed to resolve import "([^"]+)" from "([^"]+)"/.exec(trimmed) ??
      /Could not resolve "([^"]+)"/.exec(trimmed) ??
      /Module not found: (?:Error: )?Can't resolve '([^']+)'/.exec(trimmed) ??
      /Failed to resolve import "([^"]+)" from "([^"]+)"/.exec(trimmed);
    if (bundler) {
      const spec = bundler[1];
      const pkg = packageNameFromSpecifier(spec);
      const file = bundler[2]?.replace(/\\/g, "/");
      if (pkg) {
        add(make("missing-module", trimmed, contextAround(lines, index), { module: pkg, file }, [pkg]));
      } else {
        add(make("bad-import", trimmed, contextAround(lines, index), { file }, [file, spec]));
      }
      return;
    }

    const envNotFound = /Environment variable not found:\s*([A-Z0-9_]+)/.exec(trimmed);
    const envRequired =
      /(?:Missing|Undefined)\s+(?:required\s+)?(?:environment\s+variable|env(?:\s+var)?)[:\s]+["'`]?([A-Z][A-Z0-9_]+)/i.exec(trimmed) ??
      /Config validation error:\s*"([A-Za-z0-9_]+)" is required/.exec(trimmed) ??
      /["'`]?([A-Z][A-Z0-9_]{2,})["'`]?\s+(?:is required|is not set|is not defined|must be set)/.exec(trimmed);
    const envMatch = envNotFound ?? envRequired;
    if (envMatch) {
      const name = envMatch[1].toUpperCase();
      add(make("missing-env", trimmed, contextAround(lines, index), { envVars: [name] }, [name]));
      return;
    }

    if (/npm ci. can only install packages when your package\.json and package-lock\.json/i.test(trimmed)) {
      add(make("lockfile-out-of-sync", trimmed, contextAround(lines, index), {}, ["lock"]));
      return;
    }
    if (/missing script:\s*"?([A-Za-z0-9:_-]+)"?/i.test(trimmed)) {
      const script = /missing script:\s*"?([A-Za-z0-9:_-]+)"?/i.exec(trimmed)?.[1] ?? "start";
      add(make("missing-script", trimmed, contextAround(lines, index), { script }, [script]));
      return;
    }
    if (/No Output Directory named "([^"]+)" found/i.test(trimmed)) {
      const dir = /No Output Directory named "([^"]+)" found/i.exec(trimmed)?.[1];
      add(make("wrong-output-dir", trimmed, contextAround(lines, index), { file: dir }, [dir]));
      return;
    }
    if (/No open ports detected|Port scan timeout|not listening on the expected address|EADDRINUSE|Detected open ports on localhost|failed to listen on the expected port/i.test(trimmed)) {
      add(make("port-binding", trimmed, contextAround(lines, index), {}, ["port"]));
      return;
    }
    if (/npm (?:ERR!|error) code ENOENT/i.test(trimmed) && /package\.json/i.test(output)) {
      add(make("wrong-root", trimmed, contextAround(lines, index), {}, ["root"]));
      return;
    }
    if (/EBADENGINE|The engine "node" is incompatible/i.test(trimmed)) {
      add(make("node-engine", trimmed, contextAround(lines, index), {}, ["engine"]));
      return;
    }
    if (/ERESOLVE|Could not resolve dependency|unable to resolve dependency tree/i.test(trimmed)) {
      add(make("peer-deps", trimmed, contextAround(lines, index), {}, ["peer"]));
      return;
    }
    if (/@prisma\/client did not initialize yet|prisma generate|Cannot find module '\.prisma\/client/i.test(trimmed)) {
      add(make("prisma-not-generated", trimmed, contextAround(lines, index), {}, ["prisma"]));
      return;
    }
    if (/\bP3009\b|\bP3018\b|migrate found failed migrations|migration .* failed to apply/i.test(trimmed)) {
      add(make("migration-failed", trimmed, contextAround(lines, index), {}, ["migration"]));
      return;
    }
    if (/ECONNREFUSED\s+\S*:(5432|3306|27017|6379)|password authentication failed|no pg_hba\.conf entry|SSL\/TLS required|Can't reach database server|getaddrinfo ENOTFOUND .*(db|database|postgres|supabase|neon|rds)/i.test(trimmed)) {
      add(make("db-connection", trimmed, contextAround(lines, index), {}, ["db"]));
      return;
    }
    if (/JavaScript heap out of memory|exceeded the memory limit|Out of memory/i.test(trimmed)) {
      add(make("oom", trimmed, contextAround(lines, index), {}, ["oom"]));
      return;
    }
    if (/trial has expired|please select a plan|payment (?:information|required|method)|add a credit card|upgrade your plan|free instance hours/i.test(trimmed)) {
      add(make("billing", trimmed, contextAround(lines, index), {}, ["billing"]));
      return;
    }
    if (/not (?:logged in|authenticated)|unauthorized|invalid (?:api )?token|authentication (?:failed|required)|usernotloggedin|please log ?in/i.test(trimmed)) {
      add(make("auth", trimmed, contextAround(lines, index), {}, ["auth"]));
    }
  });

  const hasTsError = [...found.values()].some((d) => d.category === "typescript");
  if (found.size === 0 && /build failed|exited with|npm (?:ERR!|error)|\berror\b.*\bfailed\b|Command failed/i.test(lower)) {
    const tail = lines.filter((l) => l.trim()).slice(-12).join("\n");
    add(make("build-failed", "Build failed without a recognized error signature.", tail, {}, [tail.slice(-200)]));
  }
  void hasTsError;
  return [...found.values()];
}

/** Count TypeScript-style errors for regression detection. */
export function countErrors(diags: Diagnostic[]): number {
  return diags.filter((d) => d.category !== "build-failed").length;
}

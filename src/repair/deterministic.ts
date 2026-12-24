import * as fs from "node:fs/promises";
import * as path from "node:path";
import { indexRepository, RepoIndex } from "../analysis/repoIndex";
import { typesPackageFor } from "./policy";
import { detectPackageManager, exists, PackageJson, readPackageJson } from "./projectFacts";
import { smokeRun } from "./verifier";
import { Diagnostic, FileEdit, RepairPlan } from "./types";

/**
 * Rule-based repairs that need no AI. Each one is a minimal, reversible edit or an
 * allowlisted command, and each is still subject to the same review/verify/rollback gate.
 */
export interface DeterministicContext {
  root: string;
  index?: RepoIndex;
  pkg?: PackageJson;
}

export async function proposeDeterministicPlans(diags: Diagnostic[], ctx: DeterministicContext): Promise<RepairPlan[]> {
  const pkg = ctx.pkg ?? (await readPackageJson(ctx.root));
  const declared = new Set(Object.keys({ ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) }));
  const plans: RepairPlan[] = [];
  const by = (c: Diagnostic["category"]): Diagnostic[] => diags.filter((d) => d.category === c);

  const missing = by("missing-module");
  if (missing.length > 0) {
    const names = [...new Set(missing.map((d) => d.module).filter((m): m is string => Boolean(m)))];
    const toAdd = names.filter((n) => !declared.has(n));
    plans.push({
      source: "deterministic",
      title: toAdd.length > 0 ? `Install missing dependencies: ${toAdd.join(", ")}` : "Reinstall declared dependencies",
      diagnosisIds: missing.map((d) => d.id),
      rootCause:
        toAdd.length > 0
          ? `The code imports ${toAdd.join(", ")} but it is not listed in package.json.`
          : `${names.join(", ")} ${names.length > 1 ? "are" : "is"} declared in package.json but not installed.`,
      explanation: "Dependency problem, not a code defect: the module must be present in node_modules.",
      edits: [],
      commands: [{ kind: "install", packages: toAdd }]
    });
  }

  const types = by("missing-types");
  if (types.length > 0) {
    const names = [...new Set(types.map((d) => (d.module === "node" ? "@types/node" : typesPackageFor(d.module ?? ""))).filter((n) => n && n !== "@types/"))];
    const toAdd = names.filter((n) => !declared.has(n));
    if (toAdd.length > 0) {
      plans.push({
        source: "deterministic",
        title: `Install type declarations: ${toAdd.join(", ")}`,
        diagnosisIds: types.map((d) => d.id),
        rootCause: "TypeScript cannot find type declarations for an imported module.",
        explanation: "Adding the matching @types package as a devDependency supplies the declarations without changing code.",
        edits: [],
        commands: [{ kind: "install", packages: toAdd, dev: true }]
      });
    }
  }

  const prisma = by("prisma-not-generated");
  if (prisma.length > 0) {
    const edits: FileEdit[] = [];
    if (declared.has("prisma") && declared.has("@prisma/client") && !pkg?.scripts?.postinstall) {
      edits.push({ kind: "json-set", file: "package.json", path: ["scripts", "postinstall"], value: "prisma generate" });
    }
    plans.push({
      source: "deterministic",
      title: "Generate the Prisma client",
      diagnosisIds: prisma.map((d) => d.id),
      rootCause: "The Prisma client has not been generated, so @prisma/client cannot initialize.",
      explanation: "Run `prisma generate` now and add it as a postinstall step so cloud builds generate it too. No database changes are made.",
      edits,
      commands: [{ kind: "prisma-generate" }]
    });
  }

  const peers = by("peer-deps");
  if (peers.length > 0) {
    const npmrc = await fs.readFile(path.join(ctx.root, ".npmrc"), "utf8").catch(() => "");
    plans.push({
      source: "deterministic",
      title: "Resolve peer-dependency conflict with legacy-peer-deps",
      diagnosisIds: peers.map((d) => d.id),
      rootCause: "npm cannot satisfy conflicting peerDependency ranges.",
      explanation: "legacy-peer-deps restores npm 6 resolution; it is stored in .npmrc so the cloud build installs the same way.",
      edits: /legacy-peer-deps\s*=\s*true/.test(npmrc) ? [] : [{ kind: "append", file: ".npmrc", content: "legacy-peer-deps=true\n" }],
      commands: [{ kind: "install", packages: [], legacyPeerDeps: true }]
    });
  }

  const lock = by("lockfile-out-of-sync");
  if (lock.length > 0) {
    plans.push({
      source: "deterministic",
      title: "Resynchronise lockfile",
      diagnosisIds: lock.map((d) => d.id),
      rootCause: "package.json and the lockfile disagree, so `npm ci` refuses to install.",
      explanation: "Re-running install regenerates the lockfile from package.json.",
      edits: [],
      commands: [{ kind: "install", packages: [] }]
    });
  }

  const scripts = by("missing-script").filter((d) => d.script === "start");
  if (scripts.length > 0 && pkg) {
    const start = await inferStartScript(ctx.root, pkg, ctx.index);
    if (start) {
      plans.push({
        source: "deterministic",
        title: `Add start script: ${start}`,
        diagnosisIds: scripts.map((d) => d.id),
        rootCause: "package.json has no `start` script, so the host does not know how to run the server.",
        explanation: `Inferred from the project's entry point and build output: \`${start}\`.`,
        edits: [{ kind: "json-set", file: "package.json", path: ["scripts", "start"], value: start }],
        commands: []
      });
    }
  }

  const ports = by("port-binding");
  if (ports.length > 0) {
    const index = ctx.index ?? (await indexRepository(ctx.root));
    const edits: FileEdit[] = [];
    for (const call of index.listenCalls) {
      if (/\.(test|spec)\./.test(call.file)) {
        continue;
      }
      const text = await fs.readFile(path.join(ctx.root, call.file), "utf8").catch(() => "");
      const line = text.split(/\r?\n/)[call.line - 1];
      if (!line) {
        continue;
      }
      if (call.literalPort) {
        edits.push({ kind: "replace", file: call.file, search: line, replace: line.replace(`.listen(${call.arg}`, `.listen(Number(process.env.PORT) || ${call.arg}`) });
      }
      const host = /\.listen\([^)]*,\s*(['"])(localhost|127\.0\.0\.1)\1/.exec(line);
      if (host) {
        edits.push({ kind: "replace", file: call.file, search: line, replace: line.replace(host[0], host[0].replace(host[2], "0.0.0.0")) });
      }
    }
    const unique = edits.filter((e, i) => edits.findIndex((o) => o.kind === "replace" && e.kind === "replace" && o.file === e.file && o.search === e.search) === i);
    if (unique.length > 0) {
      plans.push({
        source: "deterministic",
        title: "Bind the server to the platform-provided PORT",
        diagnosisIds: ports.map((d) => d.id),
        rootCause: "The server listens on a hard-coded port/loopback address; cloud hosts assign PORT and route to 0.0.0.0.",
        explanation: "Use process.env.PORT (falling back to the original port locally) and bind to all interfaces.",
        edits: unique.slice(0, 3),
        commands: []
      });
    }
  }

  const outDirs = by("wrong-output-dir");
  if (outDirs.length > 0) {
    for (const candidate of ["dist", "build", "out", "public", ".output/public"]) {
      if (candidate !== outDirs[0].file && (await exists(path.join(ctx.root, candidate, "index.html")))) {
        const hasVercel = await exists(path.join(ctx.root, "vercel.json"));
        plans.push({
          source: "deterministic",
          title: `Set Vercel output directory to ${candidate}`,
          diagnosisIds: outDirs.map((d) => d.id),
          rootCause: `The host looked for "${outDirs[0].file}" but the build writes to "${candidate}".`,
          explanation: "Point the deployment at the directory the build actually produces.",
          edits: hasVercel
            ? [{ kind: "json-set", file: "vercel.json", path: ["outputDirectory"], value: candidate }]
            : [{ kind: "create", file: "vercel.json", content: `${JSON.stringify({ outputDirectory: candidate }, null, 2)}\n` }],
          commands: []
        });
        break;
      }
    }
  }
  return plans;
}

export async function inferStartScript(root: string, pkg: PackageJson, index?: RepoIndex): Promise<string | undefined> {
  const scripts = pkg.scripts ?? {};
  if (scripts["start:prod"]) {
    return "npm run start:prod";
  }
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  if (deps["@nestjs/core"] && scripts.build && (await exists(path.join(root, "src", "main.ts")))) {
    return "node dist/main";
  }
  if (pkg.main && (await exists(path.join(root, pkg.main)))) {
    return `node ${pkg.main.replace(/^\.\//, "")}`;
  }
  for (const entry of index?.entryPoints ?? []) {
    if (/\.[cm]?js$/.test(entry) && (await exists(path.join(root, entry)))) {
      return `node ${entry}`;
    }
    if (/^src\/.*\.ts$/.test(entry) && scripts.build) {
      return `node ${entry.replace(/^src\//, "dist/").replace(/\.ts$/, ".js")}`;
    }
  }
  for (const file of ["dist/main.js", "dist/index.js", "dist/server.js", "index.js", "server.js"]) {
    if (await exists(path.join(root, file))) {
      return `node ${file}`;
    }
  }
  return undefined;
}

/** Real runtime check: false only when the app demonstrably does not answer on the injected PORT. */
async function runtimeOk(root: string): Promise<boolean> {
  const r = await smokeRun(root, await detectPackageManager(root));
  return r.status !== "not-listening";
}

/** Post-repair verification for config-type diagnostics the build cannot observe. */
export async function staticCheck(diag: Diagnostic, root: string, options: { smoke?: boolean } = {}): Promise<boolean> {
  const pkg = await readPackageJson(root);
  switch (diag.category) {
    case "missing-script": {
      if (!(diag.script && pkg?.scripts?.[diag.script])) return false;
      return diag.script === "start" && options.smoke ? (await runtimeOk(root)) : true;
    }
    case "port-binding": {
      const index = await indexRepository(root);
      if (index.listenCalls.some((c) => c.literalPort && !/\.(test|spec)\./.test(c.file))) return false;
      return options.smoke ? runtimeOk(root) : true;
    }
    case "prisma-not-generated":
      return /prisma generate/.test(pkg?.scripts?.postinstall ?? "") || (await exists(path.join(root, "node_modules", ".prisma", "client", "index.js")));
    case "wrong-output-dir": {
      try {
        const v = JSON.parse(await fs.readFile(path.join(root, "vercel.json"), "utf8")) as { outputDirectory?: string };
        return Boolean(v.outputDirectory) && (await exists(path.join(root, v.outputDirectory ?? "", "index.html")));
      } catch {
        return false;
      }
    }
    default:
      return true;
  }
}

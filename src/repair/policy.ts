import { CommandExecutor } from "../core/exec";
import { Diagnostic, ProjectFacts, RepairCommand } from "./types";
import { isBuiltinModule, packageNameFromSpecifier } from "./errorClassifier";

const NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const VERSION_RE = /^[\^~]?\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?$/;

export interface PackageSpec {
  name: string;
  version?: string;
}

export function parsePackageSpec(spec: string): PackageSpec | undefined {
  const at = spec.lastIndexOf("@");
  const hasVersion = at > 0;
  const name = hasVersion ? spec.slice(0, at) : spec;
  const version = hasVersion ? spec.slice(at + 1) : undefined;
  if (!NAME_RE.test(name) || name.length > 214) {
    return undefined;
  }
  if (version !== undefined && !VERSION_RE.test(version)) {
    return undefined;
  }
  return { name, version };
}

/** Packages a repair is allowed to install: those traceable to a current diagnostic. */
export function allowedInstallNames(diags: Diagnostic[]): Set<string> {
  const allowed = new Set<string>();
  for (const d of diags) {
    if ((d.category === "missing-module" || d.category === "missing-types") && d.module) {
      if (d.category === "missing-types") {
        allowed.add(typesPackageFor(d.module));
        allowed.add(d.module);
      } else {
        allowed.add(d.module);
        allowed.add(typesPackageFor(d.module));
      }
    }
  }
  return allowed;
}

export function typesPackageFor(name: string): string {
  if (name === "node") {
    return "@types/node";
  }
  return name.startsWith("@") ? `@types/${name.slice(1).replace("/", "__")}` : `@types/${name}`;
}

export function validateCommand(command: RepairCommand, allowed: Set<string>): { ok: true } | { ok: false; reason: string } {
  if (command.kind === "prisma-generate") {
    return { ok: true };
  }
  if (command.kind !== "install") {
    return { ok: false, reason: "Unknown command kind; only install and prisma-generate are permitted." };
  }
  for (const spec of command.packages) {
    const parsed = parsePackageSpec(spec);
    if (!parsed) {
      return { ok: false, reason: `Package spec "${spec.slice(0, 60)}" is not a plain registry package (URLs, git, file and tag specs are refused).` };
    }
    if (isBuiltinModule(parsed.name)) {
      return { ok: false, reason: `"${parsed.name}" is a Node built-in, not an installable package.` };
    }
    if (!allowed.has(parsed.name)) {
      return { ok: false, reason: `Package "${parsed.name}" is not referenced by any current error; installing unrelated packages is not allowed.` };
    }
  }
  return { ok: true };
}

export function commandToArgv(command: RepairCommand, pm: ProjectFacts["packageManager"]): string[] {
  if (command.kind === "prisma-generate") {
    return pm === "pnpm" ? ["pnpm", "exec", "prisma", "generate"] : pm === "yarn" ? ["yarn", "prisma", "generate"] : ["npx", "--no-install", "prisma", "generate"];
  }
  const packages = command.packages;
  if (pm === "pnpm") {
    return packages.length === 0 ? ["pnpm", "install"] : ["pnpm", "add", ...(command.dev ? ["-D"] : []), ...packages];
  }
  if (pm === "yarn") {
    return packages.length === 0 ? ["yarn", "install"] : ["yarn", "add", ...(command.dev ? ["-D"] : []), ...packages];
  }
  return [
    "npm",
    "install",
    ...(command.legacyPeerDeps ? ["--legacy-peer-deps"] : []),
    ...(packages.length > 0 && command.dev ? ["--save-dev"] : []),
    ...packages
  ];
}

/** Verify a package exists on the registry before installing it (typosquat / hallucination guard). */
export async function packagesExistOnRegistry(
  executor: CommandExecutor,
  cwd: string,
  packages: string[]
): Promise<{ ok: boolean; missing: string[] }> {
  const missing: string[] = [];
  for (const spec of packages) {
    const parsed = parsePackageSpec(spec);
    if (!parsed) {
      missing.push(spec);
      continue;
    }
    const target = parsed.version ? `${parsed.name}@${parsed.version}` : parsed.name;
    const result = await executor.run(["npm", "view", target, "name"], { cwd, timeoutMs: 60_000 });
    if (!result.success) {
      missing.push(spec);
    }
  }
  return { ok: missing.length === 0, missing };
}

export { packageNameFromSpecifier };

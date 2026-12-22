import * as fs from "node:fs/promises";
import * as path from "node:path";
import { inferStartScript } from "../repair/deterministic";
import { planEdits, writeChanges } from "../repair/patch";
import { readPackageJson } from "../repair/projectFacts";
import { DetectionResult, DeployLogger } from "../types";
import { runCommand } from "./commandRunner";
import { syncDotenvForDeploy } from "./envSync";
import { ensureRailwayPostgres } from "./railwayEnvHelper";
import { DeploymentTarget } from "./deploymentStrategy";

export type AutoFixKind =
  | "command"
  | "package-json"
  | "env"
  | "env-sync"
  | "railway-postgres";

export interface AutoFixAction {
  kind: AutoFixKind;
  label: string;
  command?: string;
  optional?: boolean;
}

export async function applyAutoFixActions(
  projectRoot: string,
  actions: AutoFixAction[],
  detection: DetectionResult,
  logger: DeployLogger,
  options: { workspaceRoot?: string; deployTarget?: DeploymentTarget } = {}
): Promise<boolean> {
  let attempted = false;

  for (const action of actions) {
    logger(`[AI Deploy] Auto-fix: ${action.label}`);
    attempted = true;

    if (action.kind === "command" && action.command) {
      const upgrade = parseUpgradeCommand(action.command);
      const allowed = upgrade ? await isDeclaredDependency(projectRoot, upgrade.name) : isSafeAutoFixCommand(action.command);
      if (!allowed) {
        logger(`[AI Deploy] Skipped command that is not on the safe list: ${action.command.slice(0, 80)}`);
        continue;
      }
      await runCommand(projectRoot, action.command, logger, { optional: action.optional });
      continue;
    }

    if (action.kind === "package-json") {
      // Only ADDS a missing start script, inferred from the project. Never overwrites an existing one.
      const pkg = await readPackageJson(projectRoot);
      if (pkg && !pkg.scripts?.start) {
        const start = await inferStartScript(projectRoot, pkg);
        if (start) {
          const changes = await planEdits(projectRoot, [{ kind: "json-set", file: "package.json", path: ["scripts", "start"], value: start }]);
          await writeChanges(projectRoot, changes);
          logger(`[AI Deploy] Added missing start script: ${start}`);
        }
      }
      continue;
    }

    if (action.kind === "env") {
      // The host provides PORT. Hard-coded ports are fixed in code by the repair engine; .env is never modified.
      logger("[AI Deploy] PORT is provided by the host; .env is not modified.");
      continue;
    }

    if (action.kind === "env-sync") {
      const target = options.deployTarget ?? "railway";
      await syncDotenvForDeploy(projectRoot, target, logger, options.workspaceRoot);
      continue;
    }

    if (action.kind === "railway-postgres") {
      await ensureRailwayPostgres(projectRoot, logger, options.workspaceRoot);
      continue;
    }
  }

  return attempted;
}

/**
 * A command may run only if it is a plain, whitespace-separated argv from a short allowlist.
 * Any shell metacharacter (; & | < > $ ` quotes, parentheses, redirections, newlines) is
 * refused outright, so text from logs, an LLM or a repository can never chain extra commands.
 */
const SAFE_COMMANDS: RegExp[] = [
  /^npm (install|ci|rebuild|update)( --legacy-peer-deps)?$/,
  /^npm run (build|prebuild|typecheck)$/,
  /^npm audit fix$/,
  /^(railway|railway\.cmd) (status|add --service|init --json|login|logout|whoami|service link [\w-]+)$/,
  /^(vercel|npx -y vercel) (whoami|login|--version)$/,
  /^render (login|whoami|--version)$/
];

export function isSafeAutoFixCommand(command: string): boolean {
  const normalized = command.trim().replace(/\s+/g, " ");
  if (/[;&|<>$`"'\\(){}\r\n\0]/.test(normalized)) {
    return false;
  }
  return SAFE_COMMANDS.some((pattern) => pattern.test(normalized));
}

/**
 * `npm install <pkg>[@version]` suggested by a log or an LLM is accepted ONLY as an upgrade of a
 * package this project already declares. New packages go through the repair engine's policy.
 */
export function parseUpgradeCommand(command: string): { name: string } | undefined {
  const m = /^npm install (@?[a-z0-9][a-z0-9._/-]*?)(?:@[\^~]?\d[\w.-]*)?$/.exec(command.trim().replace(/\s+/g, " "));
  return m ? { name: m[1] } : undefined;
}

async function isDeclaredDependency(projectRoot: string, name: string): Promise<boolean> {
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(projectRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    return name in (pkg.dependencies ?? {}) || name in (pkg.devDependencies ?? {});
  } catch {
    return false;
  }
}

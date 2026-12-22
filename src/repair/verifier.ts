import * as path from "node:path";
import { CommandExecutor, ExecResult } from "../core/exec";
import { classifyOutput } from "./errorClassifier";
import { exists, readPackageJson } from "./projectFacts";
import { Diagnostic, ProjectFacts } from "./types";

export interface VerifyStep {
  name: string;
  argv: string[];
}

export interface VerifyResult {
  ok: boolean;
  /** False when the project exposes nothing we can run to verify (no build script, no tsconfig). */
  verifiable: boolean;
  output: string;
  diags: Diagnostic[];
  failedStep?: string;
}

export function runScriptArgv(pm: ProjectFacts["packageManager"], script: string): string[] {
  return pm === "yarn" ? ["yarn", script] : [pm, "run", script];
}

export async function buildVerifySteps(root: string, facts: ProjectFacts): Promise<VerifyStep[]> {
  const pkg = await readPackageJson(root);
  const steps: VerifyStep[] = [];
  if (pkg?.scripts?.build) {
    steps.push({ name: "build", argv: runScriptArgv(facts.packageManager, "build") });
  } else if ((await exists(path.join(root, "tsconfig.json"))) && facts.dependencies.includes("typescript")) {
    steps.push({ name: "typecheck", argv: ["npx", "--no-install", "tsc", "--noEmit"] });
  }
  return steps;
}

export function hasRealTestScript(scripts: Record<string, string>): boolean {
  const t = scripts.test;
  return Boolean(t) && !/no test specified/i.test(t);
}

export async function runVerification(
  root: string,
  steps: VerifyStep[],
  executor: CommandExecutor,
  onOutput?: (chunk: string) => void,
  timeoutMs = 10 * 60 * 1000
): Promise<VerifyResult> {
  if (steps.length === 0) {
    return { ok: false, verifiable: false, output: "No build script or TypeScript config found to verify with.", diags: [] };
  }
  let combined = "";
  for (const step of steps) {
    const result: ExecResult = await executor.run(step.argv, { cwd: root, timeoutMs, onOutput });
    combined += `\n${result.output}`;
    if (!result.success) {
      return { ok: false, verifiable: true, output: combined.trim(), diags: classifyOutput(combined), failedStep: step.name };
    }
  }
  return { ok: true, verifiable: true, output: combined.trim(), diags: [] };
}

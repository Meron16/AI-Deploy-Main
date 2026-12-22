import { DeployLogger, DetectionResult } from "../types";
import { classifyOutput } from "../repair/errorClassifier";
import { RepairReport } from "../repair/repairEngine";
import { analyzeDeploymentFailure } from "./deploymentInsight";
import { applyAutoFixActions } from "./autoFixer";
import { runOptionalDiagnostic } from "./commandRunner";
import { deployWithTarget } from "./deploymentExecutor";
import { extractDeployUrls, pickPrimaryDeployUrl } from "./deployResultParser";
import { collectDeployTargets, DeploymentTarget, TargetChoice } from "./deploymentStrategy";

export interface HealingHooks {
  /** Diagnose + repair the project using a failed cloud build as evidence. */
  repair(seedOutput: string, root: string, label: string): Promise<RepairReport>;
  maxAttempts: number;
  allowTunnelFallback: boolean;
  choice: TargetChoice;
  onProgress?(message: string): void;
  /** Called after the backend deploys and before the frontend, to wire the API URL. */
  configureFrontend?(frontendRoot: string, backendUrl: string): Promise<void>;
}

export interface TargetOutcome {
  label: string;
  target: DeploymentTarget;
  root: string;
  success: boolean;
  url?: string;
  summary: string;
  output: string;
}

export interface SelfHealingResult {
  success: boolean;
  output: string;
  strategySummary: string;
  outcomes: TargetOutcome[];
  blockers: string[];
}

export async function deployWithSelfHealing(
  workspaceRoot: string,
  detection: DetectionResult,
  logger: DeployLogger,
  hooks: HealingHooks
): Promise<SelfHealingResult> {
  const targets = collectDeployTargets(detection, workspaceRoot, hooks.choice);
  const outcomes: TargetOutcome[] = [];
  const blockers: string[] = [];
  let backendUrl: string | undefined;

  for (const t of targets) {
    if (t.label === "frontend" && backendUrl && hooks.configureFrontend) {
      hooks.onProgress?.("Configuring frontend integration");
      await hooks.configureFrontend(t.root, backendUrl).catch((e: unknown) => logger(`[AI Deploy] Could not wire the backend URL into the frontend: ${e instanceof Error ? e.message : String(e)}`));
    }
    const outcome = await deployTarget(t.root, t.label, t.target, detection, workspaceRoot, logger, hooks);
    outcomes.push(outcome);
    if (!outcome.success) {
      blockers.push(outcome.summary);
      break;
    }
    if (t.label === "backend" || t.label === "fullstack") {
      backendUrl = outcome.url;
    }
  }

  const success = outcomes.length === targets.length && outcomes.every((o) => o.success);
  return {
    success,
    output: outcomes.map((o) => `[${o.label}] ${o.output}`).join("\n\n"),
    strategySummary: outcomes.map((o) => `${o.label}:${o.target}:${o.success ? "ok" : "failed"}`).join(", "),
    outcomes,
    blockers
  };
}

async function deployTarget(
  root: string,
  label: string,
  initialTarget: DeploymentTarget,
  detection: DetectionResult,
  workspaceRoot: string,
  logger: DeployLogger,
  hooks: HealingHooks
): Promise<TargetOutcome> {
  let target = initialTarget;
  let lastOutput = "";
  const seenSignatures = new Set<string>();
  const appliedFixKeys = new Set<string>();
  const fail = (summary: string): TargetOutcome => ({ label, target, root, success: false, summary, output: `${lastOutput}\n\n[AI Deploy] ${summary}` });

  for (let attempt = 1; attempt <= hooks.maxAttempts; attempt += 1) {
    hooks.onProgress?.(`Deploying ${label} to ${target} (attempt ${attempt}/${hooks.maxAttempts})`);
    logger(`[AI Deploy] Attempt ${attempt}/${hooks.maxAttempts}: ${label} → ${target}`);

    let result: { success: boolean; output: string };
    try {
      result = await deployWithTarget(root, target, logger, workspaceRoot);
    } catch (error) {
      result = { success: false, output: error instanceof Error ? error.message : String(error) };
    }
    lastOutput = result.output;

    if (result.success) {
      const url = pickPrimaryDeployUrl(extractDeployUrls(result.output));
      return { label, target, root, success: true, url, summary: url ? `Deployed to ${url}` : "Deployed", output: result.output };
    }

    const evidence = await enrichFailureOutput(root, target, lastOutput, logger);
    const diags = classifyOutput(evidence);

    // Genuine blockers: credentials and money are never invented.
    const billing = diags.find((d) => d.category === "billing");
    if (billing) {
      if (hooks.allowTunnelFallback && label !== "frontend" && target !== "tunnel") {
        logger("[AI Deploy] Provider needs a paid plan. Tunnel fallback is enabled in settings, so the backend will be exposed from THIS machine (demo only).");
        target = "tunnel";
        continue;
      }
      return fail(`${billing.blocker} Choose a free provider in settings (aiDeploy.backendProvider) or enable it yourself.`);
    }
    const auth = diags.find((d) => d.category === "auth");
    if (auth) {
      return fail(`${auth.blocker}`);
    }

    const signature = diags.map((d) => d.id).sort().join(",") || evidence.replace(/\d+/g, "#").slice(-300);
    if (seenSignatures.has(signature)) {
      return fail("The same failure came back after a repair. Stopping instead of retrying blindly.");
    }
    seenSignatures.add(signature);

    if (attempt === hooks.maxAttempts) {
      break;
    }

    hooks.onProgress?.(`Diagnosing ${label} failure`);
    const report = await hooks.repair(evidence, root, label);
    logger(`[AI Deploy] Repair result: ${report.status} — ${report.summary}`);
    if (report.status === "blocked" || report.status === "failed" || report.status === "aborted") {
      return fail(report.blockers[0] ?? report.summary);
    }
    if (report.status === "unverified" && report.filesChanged.length === 0) {
      return fail(report.summary);
    }

    const insight = analyzeDeploymentFailure(evidence, detection);
    const providerActions = insight.autoFixActions.filter((a) => {
      const key = `${a.kind}:${a.command ?? a.label}`;
      if (appliedFixKeys.has(key)) {
        return false;
      }
      appliedFixKeys.add(key);
      return true;
    });
    if (providerActions.length > 0) {
      await applyAutoFixActions(root, providerActions, detection, logger, { workspaceRoot, deployTarget: target });
    }
    logger("[AI Deploy] Retrying deployment after verified repair…");
  }

  return fail(`Deployment did not succeed after ${hooks.maxAttempts} attempts.`);
}

async function enrichFailureOutput(root: string, target: DeploymentTarget, failureOutput: string, logger: DeployLogger): Promise<string> {
  if (target !== "railway") {
    return failureOutput;
  }
  const logs = await runOptionalDiagnostic(root, "railway logs --build --latest --lines 150", logger);
  return logs.trim() ? `${failureOutput}\n\n[Railway build logs]\n${logs}` : failureOutput;
}

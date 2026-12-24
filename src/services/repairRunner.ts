import * as vscode from "vscode";
import { defaultExtraPaths, NodeExecutor } from "../core/exec";
import { Redactor } from "../core/redact";
import { HttpRepairModel } from "../repair/model";
import { MetricsStore } from "../repair/metrics";
import { RepairPhase } from "../repair/types";
import { runRepair, RepairReport } from "../repair/repairEngine";
import { DeployLogger } from "../types";
import { getAiDeployConfig, resolveApiKey } from "./config";
import { loadProjectEnvVars } from "./envLoader";

export interface RepairRunnerDeps {
  context: vscode.ExtensionContext;
  logger: DeployLogger;
  redactor: Redactor;
  workspaceRoot: string;
  onPhase: (phase: RepairPhase, detail?: string) => void;
  isCancelled: () => boolean;
}

export const PHASE_LABEL: Record<RepairPhase, string> = {
  analyzing: "Analyzing project",
  diagnosing: "Diagnosing error",
  planning: "Planning repair",
  repairing: "Repairing issue",
  verifying: "Verifying repair",
  "rolling-back": "Rolling back unsuccessful change",
  done: "Done"
};

export async function createRepairFunction(deps: RepairRunnerDeps): Promise<(root: string, label: string, seedOutput?: string) => Promise<RepairReport>> {
  const settings = getAiDeployConfig();
  const apiKey = settings.useAiAnalysis ? await resolveApiKey(deps.context) : "";
  const model = apiKey
    ? new HttpRepairModel({ provider: settings.aiProvider, apiKey, baseUrl: settings.aiBaseUrl, model: settings.aiModel }, deps.redactor)
    : undefined;
  if (!model) {
    deps.logger("[AI Deploy] No AI API key configured: only deterministic repairs (dependencies, Prisma, ports, scripts, config) are available. Run “AI Deploy: Set AI API Key” to enable source-level repair.");
  } else {
    deps.logger(`[AI Deploy] AI repair model: ${model.name}. Relevant files are sent with secrets redacted; .env files are never sent.`);
  }
  const executor = new NodeExecutor(defaultExtraPaths());

  return async (root, label, seedOutput) => {
    const { vars } = await loadProjectEnvVars(root, deps.workspaceRoot);
    deps.redactor.addEnv(vars);
    deps.logger(`[AI Deploy] ── ${label}: verifying and repairing (${root})`);
    const price = settings.priceInputPerMillion || settings.priceOutputPerMillion ? { input: settings.priceInputPerMillion, output: settings.priceOutputPerMillion } : undefined;
    return runRepair({
      root,
      executor,
      logger: deps.logger,
      model,
      redactor: deps.redactor,
      seedOutput,
      envKeys: Object.keys(vars),
      maxAttempts: settings.maxRetries,
      testMode: settings.verifyWithTests ? "regression" : "off",
      runtimeSmoke: true,
      metrics: new MetricsStore(root, price),
      onPhase: deps.onPhase,
      isCancelled: deps.isCancelled,
      confirm: async (message, details) => {
        const choice = await vscode.window.showWarningMessage(message, { modal: true, detail: details.join("\n") }, "Apply change");
        return choice === "Apply change";
      }
    });
  };
}

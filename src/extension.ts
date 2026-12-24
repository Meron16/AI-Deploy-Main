import * as path from "node:path";
import * as vscode from "vscode";
import { guessApiUrlVariable } from "./core/envPolicy";
import { defaultExtraPaths, NodeExecutor } from "./core/exec";
import { verifyHttp } from "./core/health";
import { Redactor } from "./core/redact";
import { indexRepository } from "./analysis/repoIndex";
import { classifyService } from "./analysis/serviceKind";
import { commitAndPush, gitSyncState } from "./core/git";
import { gatherRequirements } from "./providers/requirements";
import { recommendProvider } from "./providers/recommend";
import { ProviderId } from "./providers/types";
import { MetricsStore } from "./repair/metrics";
import { RepairReport } from "./repair/repairEngine";
import { RepairPhase } from "./repair/types";
import { SECRET_KEY, getAiDeployConfig } from "./services/config";
import { getOrCreateDeployTerminal, setTerminalRedactor } from "./services/commandRunner";
import { prepareForDeployment } from "./services/deploymentPreparation";
import { TargetChoice } from "./services/deploymentStrategy";
import { loadProjectEnvVars } from "./services/envLoader";
import { syncEnvToVercel } from "./services/envSync";
import { detectProjectType } from "./services/projectDetector";
import { runDeployPreflight } from "./services/preflightChecker";
import { PHASE_LABEL, createRepairFunction } from "./services/repairRunner";
import { RENDER_SECRET_KEY, setRenderApiKeyGetter } from "./services/renderApiDeployer";
import { deployWithSelfHealing } from "./services/selfHealingDeployer";
import { finishDeployStatus, startDeployStatus, updateDeployStatus } from "./services/deployStatus";
import { validateProject } from "./services/validation";
import { DetectionResult } from "./types";
import { Dashboard, recordDeploy } from "./ui/dashboard";

const VERSION = "0.6.1";

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("AI Deploy");
  context.subscriptions.push(output);
  let running = false;

  const workspace = (): string | undefined => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

  const makeLogger = (redactor: Redactor) => (message: string): void => {
    output.appendLine(redactor.redact(message));
  };

  /** Seed the redactor with every .env value in the project before anything is logged. */
  const buildRedactor = async (roots: string[], workspaceRoot: string): Promise<Redactor> => {
    const redactor = new Redactor();
    for (const root of new Set([workspaceRoot, ...roots])) {
      redactor.addEnv((await loadProjectEnvVars(root)).vars);
    }
    setTerminalRedactor(redactor);
    return redactor;
  };

  const deploy = vscode.commands.registerCommand("ai-deploy.deployProject", async () => {
    const workspaceRoot = workspace();
    if (!workspaceRoot) {
      void vscode.window.showErrorMessage("AI Deploy: open a project folder first.");
      return;
    }
    if (running) {
      void vscode.window.showWarningMessage("AI Deploy is already running.");
      return;
    }
    running = true;
    startDeployStatus("Starting…");
    output.clear();
    output.show(true);

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "AI Deploy", cancellable: true },
      async (progress, token) => {
        const step = (message: string): void => {
          progress.report({ message });
          updateDeployStatus(message);
        };
        let logger: (m: string) => void = (m) => output.appendLine(m);
        try {
          step("Analyzing project");
          const detection = await detectProjectType(workspaceRoot);
          const roots = [detection.layout.backendRoot, detection.layout.frontendRoot].filter((r): r is string => Boolean(r));
          const redactor = await buildRedactor(roots, workspaceRoot);
          logger = makeLogger(redactor);
          const settings = getAiDeployConfig();
          logger(`[AI Deploy] v${VERSION} — ${detection.projectType} (${detection.framework}), layout: ${detection.layout.kind}`);
          getOrCreateDeployTerminal(workspaceRoot);
          const cls = await classifyService(detection.layout.backendRoot ?? workspaceRoot, await indexRepository(detection.layout.backendRoot ?? workspaceRoot));
          logger(`[AI Deploy] Detected: ${cls.kind.toUpperCase()} (${cls.framework}, ${cls.confidence} confidence). Evidence: ${cls.evidence.join("; ")}`);

          step("Understanding architecture");
          const choice = await chooseProviders(workspaceRoot, detection, settings, logger);
          if (!choice) {
            finishDeployStatus(false, "No compatible provider");
            return;
          }

          step("Checking deployment requirements");
          const targets = new Set<ProviderId>([choice.backend ?? "render", choice.frontend ?? "vercel"]);
          await runDeployPreflight(detection.layout.backendRoot ?? workspaceRoot, [...targets], logger);

          const onPhase = (phase: RepairPhase, detail?: string): void => step(`${PHASE_LABEL[phase]}${detail ? ` — ${detail}` : ""}`);
          const repairFn = await createRepairFunction({ context, logger, redactor, workspaceRoot, onPhase, isCancelled: () => token.isCancellationRequested });

          step("Building application");
          const prep = await prepareForDeployment(workspaceRoot, detection, logger, (root, label) => repairFn(root, label));
          prep.reports.forEach(({ label, report }) => logReport(logger, label, report));
          if (!prep.ok) {
            finishDeployStatus(false, "Blocked before deploy");
            await showFailure("The project could not be built, so nothing was deployed.", prep.blockers, output);
            return;
          }

          // Git-based hosts (Render) build from the remote: local repairs are invisible until pushed.
          if ([choice.backend, choice.frontend].includes("render")) {
            const changed = [...new Set(prep.reports.flatMap(({ root, report }) => report.filesChanged.map((f) => path.relative(workspaceRoot, path.join(root, f)).replace(/\\/g, "/"))))];
            const exec = new NodeExecutor(defaultExtraPaths());
            const sync = await gitSyncState(exec, workspaceRoot, changed);
            if (sync.isRepo && (sync.dirty.length > 0 || sync.ahead > 0)) {
              const files = sync.dirty.length > 0 ? sync.dirty : changed;
              const pick = await vscode.window.showWarningMessage(
                "Render builds from GitHub, so it cannot see the repairs AI Deploy made locally.",
                { modal: true, detail: `Commit and push ${files.length} file(s) to branch "${sync.branch}"?
${files.join("\n")}\n\nOnly these files are committed; your other changes are untouched.` },
                "Commit & push"
              );
              if (pick !== "Commit & push") {
                finishDeployStatus(false, "Repairs not pushed");
                await showFailure("Render would build the old, broken code. Nothing was deployed.", ["Commit and push the repaired files, then run AI Deploy again."], output);
                return;
              }
              const pushed = await commitAndPush(exec, workspaceRoot, files, "AI Deploy: verified build repairs");
              logger(`[AI Deploy] Git: ${pushed.ok ? pushed.detail : `push failed — ${pushed.detail}`}`);
              if (!pushed.ok) {
                finishDeployStatus(false, "Push failed");
                await showFailure("Could not push the repairs.", [pushed.detail], output);
                return;
              }
            }
          }

          step("Preparing provider configuration");
          const result = await deployWithSelfHealing(workspaceRoot, detection, logger, {
            repair: (seed, root, label) => repairFn(root, label, seed),
            maxAttempts: settings.maxRetries,
            allowTunnelFallback: settings.allowTunnelFallback,
            choice,
            onProgress: step,
            configureFrontend: async (frontendRoot, backendUrl) => {
              const index = await indexRepository(frontendRoot);
              const variable = guessApiUrlVariable([...index.envUsage.keys()]);
              if (!variable) {
                logger("[AI Deploy] Could not tell which variable carries the API URL in the frontend; not guessing. Set it manually if your frontend needs the backend address.");
                return;
              }
              const existing = (await loadProjectEnvVars(frontendRoot)).vars;
              if (existing[variable]) {
                logger(`[AI Deploy] ${variable} is already set in the frontend .env; keeping your value.`);
                return;
              }
              logger(`[AI Deploy] Pointing ${variable} at the deployed backend.`);
              await syncEnvToVercel(frontendRoot, { [variable]: backendUrl }, logger);
            }
          });

          if (!result.success) {
            finishDeployStatus(false, "Failed");
            await showFailure("Deployment did not complete.", result.blockers, output);
            return;
          }

          step("Verifying deployment");
          const lines: string[] = [];
          let healthyAll = true;
          for (const outcome of result.outcomes) {
            if (!outcome.url) {
              lines.push(`${outcome.label} (${outcome.target}): deployed, no URL reported`);
              continue;
            }
            const health = await verifyHttp(outcome.url);
            healthyAll &&= health.healthy;
            lines.push(`${outcome.label} (${outcome.target}): ${outcome.url} — ${health.healthy ? `responding (${health.detail})` : `NOT responding yet (${health.detail})`}`);
          }
          lines.forEach((l) => logger(`[AI Deploy] ${l}`));
          finishDeployStatus(healthyAll, healthyAll ? "Deployed" : "Deployed, not responding");
          await recordDeploy(context, { at: new Date().toLocaleString(), ok: healthyAll, lines });
          const primary = [...result.outcomes].reverse().find((o) => o.url)?.url;
          const open = "Open app";
          const message = `${healthyAll ? "Deployment verified" : "Deployed, but a URL is not responding yet"}:\n${lines.join("\n")}`;
          const pick = healthyAll ? await vscode.window.showInformationMessage(message, open) : await vscode.window.showWarningMessage(message, open);
          if (pick === open && primary) {
            await vscode.env.openExternal(vscode.Uri.parse(primary));
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          logger(`[AI Deploy] Pipeline error: ${message}`);
          finishDeployStatus(false, "Error");
          void vscode.window.showErrorMessage(`AI Deploy: ${message.slice(0, 300)}`);
        }
      }
    );
    running = false;
  });

  const validate = vscode.commands.registerCommand("ai-deploy.validateProject", async () => {
    const workspaceRoot = workspace();
    if (!workspaceRoot) {
      void vscode.window.showErrorMessage("AI Deploy: open a project folder first.");
      return;
    }
    output.clear();
    output.show(true);
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "AI Deploy: validating project" }, async () => {
      try {
        const detection = await detectProjectType(workspaceRoot);
        const redactor = await buildRedactor([detection.layout.backendRoot, detection.layout.frontendRoot].filter((r): r is string => Boolean(r)), workspaceRoot);
        const logger = makeLogger(redactor);
        const settings = getAiDeployConfig();
        const report = await validateProject(workspaceRoot, detection, new NodeExecutor(defaultExtraPaths()), {
          allowPaid: settings.allowPaidProviders,
          runBuild: true,
          onOutput: (c) => c.split(/\r?\n/).filter(Boolean).forEach(logger),
          preferred: { backend: settings.backendProvider, frontend: settings.frontendProvider }
        });
        const icon = { error: "✖", warning: "⚠", info: "•" } as const;
        report.findings.forEach((f) => logger(`${icon[f.level]} [${f.area}] ${f.message}`));
        const errors = report.findings.filter((f) => f.level === "error").length;
        const warnings = report.findings.filter((f) => f.level === "warning").length;
        const text = `Validation: ${errors} error(s), ${warnings} warning(s). Nothing was changed or deployed.`;
        if (errors > 0) {
          void vscode.window.showErrorMessage(text);
        } else {
          void vscode.window.showInformationMessage(text);
        }
      } catch (error) {
        void vscode.window.showErrorMessage(`AI Deploy validation failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  });

  const dashboard = vscode.commands.registerCommand("ai-deploy.openDashboard", () => Dashboard.show(context));
  const barItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  barItem.text = "$(rocket) AI Deploy";
  barItem.tooltip = "Open the AI Deploy dashboard";
  barItem.command = "ai-deploy.openDashboard";
  barItem.show();
  context.subscriptions.push(barItem);

  const setKey = vscode.commands.registerCommand("ai-deploy.setApiKey", async () => {
    const key = await vscode.window.showInputBox({ title: "AI Deploy: AI API key", prompt: "Stored encrypted in VS Code Secret Storage — never in settings.json or your repository.", password: true, ignoreFocusOut: true });
    if (key === undefined) {
      return;
    }
    if (key.trim()) {
      await context.secrets.store(SECRET_KEY, key.trim());
      void vscode.window.showInformationMessage("AI Deploy: API key saved securely.");
    } else {
      await context.secrets.delete(SECRET_KEY);
      void vscode.window.showInformationMessage("AI Deploy: API key removed.");
    }
  });

  setRenderApiKeyGetter(async () => context.secrets.get(RENDER_SECRET_KEY));
  const setRenderKey = vscode.commands.registerCommand("ai-deploy.setRenderApiKey", async () => {
    const key = await vscode.window.showInputBox({ title: "AI Deploy: Render API key", prompt: "Stored encrypted in VS Code Secret Storage — never in settings.json, your repository or a terminal. Leave empty to remove.", password: true, ignoreFocusOut: true });
    if (key === undefined) {
      return;
    }
    if (key.trim()) {
      await context.secrets.store(RENDER_SECRET_KEY, key.trim());
      void vscode.window.showInformationMessage("AI Deploy: Render API key saved securely.");
    } else {
      await context.secrets.delete(RENDER_SECRET_KEY);
      void vscode.window.showInformationMessage("AI Deploy: Render API key removed.");
    }
  });

  const metrics = vscode.commands.registerCommand("ai-deploy.showMetrics", async () => {
    const root = workspace();
    if (!root) {
      return;
    }
    const s = await new MetricsStore(root).summary();
    const pct = (v: number | null): string => (v === null ? "n/a" : `${Math.round(v * 100)}%`);
    output.show(true);
    output.appendLine(`[AI Deploy] Local repair metrics (${s.sessions} session(s)): success ${pct(s.repairSuccessRate)}, failure ${pct(s.repairFailureRate)}, regression ${pct(s.regressionRate)}, avg repair ${s.avgRepairSeconds === null ? "n/a" : `${s.avgRepairSeconds.toFixed(0)}s`}, tokens ${s.totalTokens}.`);
  });

  context.subscriptions.push(dashboard, deploy, validate, setKey, setRenderKey, metrics);
}

export function deactivate(): void {
  // Nothing to tear down.
}

function logReport(logger: (m: string) => void, label: string, report: RepairReport): void {
  logger(`[AI Deploy] ${label}: ${report.status.toUpperCase()} — ${report.summary}`);
  report.attempts.forEach((a) => logger(`  attempt ${a.attempt} [${a.source}] ${a.title}: ${a.outcome}${a.detail ? ` — ${a.detail.slice(0, 160)}` : ""}`));
  report.notes.forEach((n) => logger(`  note: ${n}`));
  if (report.filesChanged.length > 0) {
    logger(`  files changed (kept): ${report.filesChanged.join(", ")}`);
  }
}

async function chooseProviders(
  workspaceRoot: string,
  detection: DetectionResult,
  settings: ReturnType<typeof getAiDeployConfig>,
  logger: (m: string) => void
): Promise<TargetChoice | undefined> {
  const executor = new NodeExecutor(defaultExtraPaths());
  const choice: TargetChoice = {};
  const roles: Array<{ label: "backend" | "frontend"; root: string; kind: "backend" | "frontend" | "fullstack"; framework: string; preferred: "auto" | ProviderId }> = [];
  const mono = detection.layout.kind === "monorepo" && detection.layout.backendRoot && detection.layout.frontendRoot;
  if (mono) {
    roles.push({ label: "backend", root: detection.layout.backendRoot as string, kind: "backend", framework: detection.framework.split("+").pop()?.trim() ?? "node.js", preferred: settings.backendProvider });
    roles.push({ label: "frontend", root: detection.layout.frontendRoot as string, kind: "frontend", framework: detection.framework.split("+")[0].trim(), preferred: settings.frontendProvider });
  } else if (["react", "vite", "next", "nuxt"].includes(detection.projectType)) {
    roles.push({ label: "frontend", root: workspaceRoot, kind: "frontend", framework: detection.framework, preferred: settings.frontendProvider });
  } else {
    roles.push({ label: "backend", root: workspaceRoot, kind: "backend", framework: detection.framework, preferred: settings.backendProvider });
  }

  for (const role of roles) {
    const req = await gatherRequirements(role.root, role.kind, role.framework, executor, { allowCardRequired: settings.allowPaidProviders, allowLocalTunnel: settings.allowTunnelFallback });
    const rec = recommendProvider(req, role.preferred === "auto" ? undefined : role.preferred);
    if (!rec.chosen) {
      const why = rec.rejected.map((r) => `• ${r.reason}`).join("\n");
      logger(`[AI Deploy] No compatible provider for the ${role.label}:\n${why}`);
      void vscode.window.showErrorMessage(`AI Deploy: no compatible provider for the ${role.label}. ${rec.rejected[0]?.reason ?? ""}`, "Show details").then((c) => c && vscode.commands.executeCommand("workbench.action.output.toggleOutput"));
      return undefined;
    }
    logger(`[AI Deploy] ${role.label} provider: ${rec.chosen}${role.preferred === "auto" ? " (recommended)" : " (your preference)"} — ${rec.ranked[0]?.reasons.join(", ")}. Status: experimental (not yet verified against a real account).`);
    choice[role.label] = rec.chosen;
  }
  return choice;
}

async function showFailure(headline: string, blockers: string[], output: vscode.OutputChannel): Promise<void> {
  const detail = blockers.slice(0, 3).join("\n");
  output.appendLine(`[AI Deploy] ${headline}\n${detail}`);
  const pick = await vscode.window.showErrorMessage(`AI Deploy: ${headline}\n${detail}`.slice(0, 600), "Show details");
  if (pick) {
    output.show(true);
  }
}

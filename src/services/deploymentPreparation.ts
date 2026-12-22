import * as fs from "node:fs/promises";
import * as path from "node:path";
import { RepairReport } from "../repair/repairEngine";
import { DeployLogger, DetectionResult } from "../types";
import { runCommand } from "./commandRunner";
import { formatEnvKeySummary, loadProjectEnvVars } from "./envLoader";

export interface PreparationResult {
  ok: boolean;
  reports: Array<{ root: string; label: string; report: RepairReport }>;
  blockers: string[];
}

/**
 * Pre-deploy: install dependencies, then run the repair engine on every deploy root. The
 * engine verifies with a real build, so a broken project is repaired BEFORE it is sent to a
 * cloud host — and is never deployed if it cannot be fixed.
 */
export async function prepareForDeployment(
  workspaceRoot: string,
  detection: DetectionResult,
  logger: DeployLogger,
  repair: (root: string, label: string) => Promise<RepairReport>
): Promise<PreparationResult> {
  const roots = collectDeployRoots(workspaceRoot, detection);
  const installRoot = detection.layout.kind === "monorepo" ? workspaceRoot : roots[0]?.root ?? workspaceRoot;
  await ensureDependenciesInstalled(installRoot, logger);

  const result: PreparationResult = { ok: true, reports: [], blockers: [] };
  for (const { root, label } of roots) {
    await logEnvironment(root, workspaceRoot, logger);
    const report = await repair(root, label);
    result.reports.push({ root, label, report });
    if (report.status === "blocked" || report.status === "failed" || report.status === "aborted") {
      result.ok = false;
      result.blockers.push(`${label}: ${report.blockers[0] ?? report.summary}`);
    }
  }
  return result;
}

function collectDeployRoots(workspaceRoot: string, detection: DetectionResult): Array<{ root: string; label: string }> {
  if (detection.layout.kind === "monorepo" && detection.layout.backendRoot && detection.layout.frontendRoot) {
    return [
      { root: detection.layout.backendRoot, label: "backend" },
      { root: detection.layout.frontendRoot, label: "frontend" }
    ];
  }
  return [{ root: workspaceRoot, label: detection.projectType === "node" ? "backend" : "app" }];
}

async function ensureDependenciesInstalled(installRoot: string, logger: DeployLogger): Promise<void> {
  const hasModules = await fs.access(path.join(installRoot, "node_modules")).then(() => true, () => false);
  if (hasModules) {
    return;
  }
  logger(`[AI Deploy] node_modules missing — installing dependencies in ${installRoot}`);
  const result = await runCommand(installRoot, "npm install", logger);
  if (!result.success) {
    logger("[AI Deploy] npm install failed — the repair engine will diagnose it.");
  }
}

async function logEnvironment(root: string, workspaceRoot: string, logger: DeployLogger): Promise<void> {
  const { vars, sources } = await loadProjectEnvVars(root, workspaceRoot);
  if (sources.length === 0) {
    logger("[AI Deploy] No .env file found for this service (values are never printed).");
  } else {
    logger(`[AI Deploy] Environment keys ready: ${formatEnvKeySummary(vars)}`);
  }
}

export async function isNpmWorkspaceRoot(dir: string): Promise<boolean> {
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8")) as { workspaces?: unknown };
    return Array.isArray(pkg.workspaces) ? pkg.workspaces.length > 0 : Boolean(pkg.workspaces);
  } catch {
    return false;
  }
}

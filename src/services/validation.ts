import * as fs from "node:fs/promises";
import * as path from "node:path";
import { indexRepository } from "../analysis/repoIndex";
import { analyzeEnvironment, EnvFinding } from "../core/envPolicy";
import { CommandExecutor } from "../core/exec";
import { gatherRequirements } from "../providers/requirements";
import { recommendProvider } from "../providers/recommend";
import { Recommendation, ServiceKind } from "../providers/types";
import { Diagnostic } from "../repair/types";
import { readPackageJson, readProjectFacts } from "../repair/projectFacts";
import { buildVerifySteps, runVerification } from "../repair/verifier";
import { DetectionResult } from "../types";
import { loadProjectEnvVars } from "./envLoader";

export interface Finding {
  level: "error" | "warning" | "info";
  area: string;
  message: string;
}

export interface ServiceReport {
  label: string;
  root: string;
  kind: ServiceKind;
  recommendation: Recommendation;
}

export interface ValidationReport {
  findings: Finding[];
  diagnostics: Diagnostic[];
  services: ServiceReport[];
  ok: boolean;
}

export async function validateProject(
  workspaceRoot: string,
  detection: DetectionResult,
  executor: CommandExecutor,
  options: { allowPaid: boolean; runBuild: boolean; onOutput?: (chunk: string) => void; preferred?: { backend?: string; frontend?: string } }
): Promise<ValidationReport> {
  const findings: Finding[] = [];
  const add = (level: Finding["level"], area: string, message: string): void => {
    findings.push({ level, area, message });
  };
  const diagnostics: Diagnostic[] = [];
  const services: ServiceReport[] = [];

  const roles: Array<{ label: string; root: string; kind: ServiceKind }> =
    detection.layout.kind === "monorepo" && detection.layout.backendRoot && detection.layout.frontendRoot
      ? [
          { label: "backend", root: detection.layout.backendRoot, kind: "backend" },
          { label: "frontend", root: detection.layout.frontendRoot, kind: "frontend" }
        ]
      : [{ label: detection.projectType === "node" ? "backend" : "app", root: workspaceRoot, kind: detection.projectType === "node" ? "backend" : detection.projectType === "fullstack" ? "fullstack" : "frontend" }];

  add("info", "project", `${detection.projectType} (${detection.framework}), layout: ${detection.layout.kind}`);

  const usedByRole: Record<string, string[]> = {};
  const definedByRole: Record<string, string[]> = {};

  for (const role of roles) {
    const pkg = await readPackageJson(role.root);
    const facts = await readProjectFacts(role.root);
    add("info", role.label, `package manager: ${facts.packageManager}, framework: ${facts.framework}`);
    if (!pkg) {
      add("error", role.label, `No package.json in ${path.relative(workspaceRoot, role.root) || "."}.`);
      continue;
    }
    if (!pkg.scripts?.build && role.kind !== "backend") {
      add("error", role.label, "No build script; the frontend cannot be built for deployment.");
    }
    if (role.kind === "backend" && !pkg.scripts?.start && !pkg.scripts?.["start:prod"]) {
      add("warning", role.label, "No start script; AI Deploy can add one during repair.");
    }
    if (facts.packageManager !== "npm") {
      add("warning", role.label, `${facts.packageManager} project: dependency repairs use ${facts.packageManager}, but provider CLIs assume npm-compatible installs.`);
    }

    const index = await indexRepository(role.root);
    usedByRole[role.label] = [...index.envUsage.keys()];
    const env = await loadProjectEnvVars(role.root, role.root === workspaceRoot ? undefined : undefined);
    definedByRole[role.label] = Object.keys(env.vars);
    add("info", role.label, `${index.files.size} source files, ${index.routeCount} routes, entry points: ${index.entryPoints.join(", ") || "none found"}${index.truncated ? " (index truncated)" : ""}`);
    if (index.prismaModels.length > 0) {
      add("info", role.label, `Prisma schema with ${index.prismaModels.length} model(s).`);
    }
    const literal = index.listenCalls.find((c) => c.literalPort);
    if (literal) {
      add("warning", role.label, `${literal.file}:${literal.line} listens on a hard-coded port; cloud hosts assign PORT (auto-repairable).`);
    }

    const requirements = await gatherRequirements(role.root, role.kind, facts.framework, executor, { allowCardRequired: options.allowPaid, allowLocalTunnel: false });
    const preferred = (role.kind === "frontend" ? options.preferred?.frontend : options.preferred?.backend) as never;
    const recommendation = recommendProvider(requirements, preferred && preferred !== "auto" ? preferred : undefined);
    services.push({ label: role.label, root: role.root, kind: role.kind, recommendation });
    if (!recommendation.chosen) {
      add("error", role.label, `No compatible provider: ${recommendation.rejected.map((r) => r.reason).slice(0, 3).join(" ")}`);
    } else {
      add("info", role.label, `Recommended provider: ${recommendation.chosen} (${recommendation.ranked[0]?.reasons.join(", ")})`);
    }
  }

  const gitignore = await fs.readFile(path.join(workspaceRoot, ".gitignore"), "utf8").catch(() => "");
  const tracked = await executor.run(["git", "ls-files", "--error-unmatch", ".env"], { cwd: workspaceRoot, timeoutMs: 15_000 });
  const envFindings: EnvFinding[] = analyzeEnvironment({
    usedByBackend: usedByRole.backend ?? usedByRole.app ?? [],
    usedByFrontend: usedByRole.frontend ?? [],
    definedBackend: definedByRole.backend ?? definedByRole.app ?? [],
    definedFrontend: definedByRole.frontend ?? [],
    envFileTracked: tracked.success,
    envIgnored: /^\s*\.env(\.\*|\.local)?\s*$/m.test(gitignore) || /^\s*\*\.env\s*$/m.test(gitignore)
  });
  envFindings.forEach((f) => add(f.level, "environment", f.message));

  if (options.runBuild) {
    for (const role of roles) {
      const facts = await readProjectFacts(role.root);
      const steps = await buildVerifySteps(role.root, facts);
      const hasModules = await fs.access(path.join(role.root, "node_modules")).then(() => true, () => false);
      if (!hasModules) {
        add("warning", role.label, "node_modules is missing — run an install (AI Deploy Project does this automatically) to verify the build.");
        continue;
      }
      const result = await runVerification(role.root, steps, executor, options.onOutput);
      if (!result.verifiable) {
        add("warning", role.label, "No build script or tsconfig, so the build cannot be verified.");
      } else if (result.ok) {
        add("info", role.label, "Local build passes.");
      } else {
        diagnostics.push(...result.diags);
        add("error", role.label, `Local build fails: ${result.diags[0] ? `${result.diags[0].code ? `${result.diags[0].code} ` : ""}${result.diags[0].message}` : "see output"}`);
        result.diags.slice(0, 5).forEach((d) => add("error", role.label, `[${d.domain}/${d.category}] ${d.file ? `${d.file}${d.line ? `:${d.line}` : ""} ` : ""}${d.code ? `${d.code} ` : ""}${d.message.slice(0, 140)}${d.blocker ? " — blocker: needs you" : " — auto-repairable"}`));
      }
    }
  }

  return { findings, diagnostics, services, ok: !findings.some((f) => f.level === "error") };
}

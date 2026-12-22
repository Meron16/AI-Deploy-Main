import { DetectionResult } from "../types";
import { ProviderId } from "../providers/types";

export type DeploymentTarget = ProviderId;

export interface TargetChoice {
  backend?: DeploymentTarget;
  frontend?: DeploymentTarget;
}

export interface DeploymentStrategy {
  category: "frontend" | "backend" | "fullstack";
  primaryTarget: DeploymentTarget;
  rationale: string;
}

export function buildDeploymentStrategy(detection: DetectionResult, choice: TargetChoice = {}): DeploymentStrategy {
  const frontend = choice.frontend ?? "vercel";
  const backend = choice.backend ?? "render";

  if (["react", "vite", "next", "nuxt"].includes(detection.projectType)) {
    return { category: "frontend", primaryTarget: frontend, rationale: `${detection.framework} frontend → ${frontend}.` };
  }
  if (detection.projectType === "fullstack") {
    return { category: "fullstack", primaryTarget: backend, rationale: `Fullstack: backend → ${backend}, frontend → ${frontend}.` };
  }
  return { category: "backend", primaryTarget: backend, rationale: `Backend → ${backend}.` };
}

export interface DeployTarget {
  root: string;
  target: DeploymentTarget;
  label: "backend" | "frontend" | "fullstack";
}

/** Backend always precedes frontend: the frontend needs the backend URL. */
export function collectDeployTargets(detection: DetectionResult, workspaceRoot: string, choice: TargetChoice = {}): DeployTarget[] {
  if (detection.layout.kind === "monorepo" && detection.layout.backendRoot && detection.layout.frontendRoot) {
    return [
      { root: detection.layout.backendRoot, target: choice.backend ?? "render", label: "backend" },
      { root: detection.layout.frontendRoot, target: choice.frontend ?? "vercel", label: "frontend" }
    ];
  }
  const strategy = buildDeploymentStrategy(detection, choice);
  return [{ root: workspaceRoot, target: strategy.primaryTarget, label: strategy.category === "frontend" ? "frontend" : strategy.category === "backend" ? "backend" : "fullstack" }];
}

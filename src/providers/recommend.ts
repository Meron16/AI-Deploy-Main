import { CATALOG } from "./catalog";
import { ProjectRequirements, ProviderCapabilities, ProviderId, Recommendation } from "./types";

/**
 * Pick a provider for a service. Incompatible providers are REJECTED (never ranked), paid
 * options are rejected unless allowed, and an existing deployment target wins ties.
 */
export function recommendProvider(req: ProjectRequirements, preferred?: ProviderId): Recommendation {
  const rejected: Recommendation["rejected"] = [];
  const ranked: Recommendation["ranked"] = [];

  for (const p of Object.values(CATALOG)) {
    const reason = incompatibility(p, req);
    if (reason) {
      rejected.push({ id: p.id, reason });
      continue;
    }
    ranked.push(score(p, req));
  }
  ranked.sort((a, b) => b.score - a.score);

  if (preferred) {
    const rej = rejected.find((r) => r.id === preferred);
    if (rej) {
      return { chosen: undefined, ranked, rejected: [...rejected] };
    }
    const hit = ranked.find((r) => r.id === preferred);
    if (hit) {
      return { chosen: preferred, ranked: [hit, ...ranked.filter((r) => r.id !== preferred)], rejected };
    }
  }
  return { chosen: ranked[0]?.id, ranked, rejected };
}

function incompatibility(p: ProviderCapabilities, req: ProjectRequirements): string | undefined {
  if (!p.kinds.includes(req.kind)) {
    return `${p.label} does not host ${req.kind} services.`;
  }
  if (p.id === "tunnel" && !req.allowLocalTunnel) {
    return "A tunnel exposes your own machine and is only used when you explicitly allow it.";
  }
  if (req.kind !== "frontend" && !p.runtimes.some((r) => req.framework.toLowerCase().includes(r) || r === "node.js")) {
    return `${p.label} has no integration for ${req.framework}.`;
  }
  if (req.kind === "frontend" && !p.runtimes.some((r) => req.framework.toLowerCase().includes(r))) {
    return `${p.label} has no integration for ${req.framework}.`;
  }
  if (req.needsWebsockets && !p.websockets) {
    return `${p.label} cannot keep WebSocket connections open.`;
  }
  if (req.needsPersistentDisk && !p.persistentDisk) {
    return `${p.label} has no persistent disk; the project needs one.`;
  }
  if (req.needsBackgroundWorker && !p.backgroundWorkers) {
    return `${p.label} free services cannot run background workers.`;
  }
  if (p.needsGitRemote && !req.hasGitRemote) {
    return `${p.label} builds from a git remote and none is configured.`;
  }
  if (p.freeTier !== "free" && !req.allowCardRequired) {
    return `${p.label} needs a payment method/plan; AI Deploy will not choose it without your authorization.`;
  }
  return undefined;
}

function score(p: ProviderCapabilities, req: ProjectRequirements): { id: ProviderId; score: number; reasons: string[] } {
  const reasons: string[] = [];
  let s = 50;
  if (req.existing.includes(p.id)) {
    s += 30;
    reasons.push("already used by this project");
  }
  if (p.freeTier === "free") {
    s += 15;
    reasons.push("free tier");
  }
  if (!p.coldStarts) {
    s += 4;
    reasons.push("no cold starts");
  }
  if (req.needsDatabase && p.id === "railway") {
    s += 6;
    reasons.push("managed Postgres available");
  }
  if (req.kind === "frontend" && p.id === "vercel" && req.framework.toLowerCase().includes("next")) {
    s += 10;
    reasons.push("first-party Next.js host");
  }
  if (p.status === "verified") {
    s += 8;
    reasons.push("integration verified against a real account");
  }
  return { id: p.id, score: s, reasons };
}

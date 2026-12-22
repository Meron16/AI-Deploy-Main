export type ProviderId = "render" | "railway" | "fly" | "vercel" | "tunnel";
export type ServiceKind = "backend" | "frontend" | "fullstack";

/**
 * - "experimental": integration code exists and is covered by mocked tests, but has NOT been
 *   exercised against a real account in this repository's test suite.
 * - "verified": exercised end-to-end against a real account (record the date in `verifiedOn`).
 * - "local-only": not a hosting provider; exposes this machine to the internet.
 */
export type ProviderStatus = "experimental" | "verified" | "local-only";

export interface ProviderCapabilities {
  id: ProviderId;
  label: string;
  status: ProviderStatus;
  verifiedOn?: string;
  kinds: ServiceKind[];
  /** Node frameworks the integration is written for (lower-case, matches detector output). */
  runtimes: string[];
  freeTier: "free" | "free-trial-or-card" | "paid";
  websockets: boolean;
  persistentDisk: boolean;
  backgroundWorkers: boolean;
  /** Needs the repo pushed to a git host (build happens remotely from git). */
  needsGitRemote: boolean;
  coldStarts: boolean;
  cli: { command: string; authCheck: string[] };
  notes: string;
}

export interface ProjectRequirements {
  kind: ServiceKind;
  framework: string;
  needsWebsockets: boolean;
  needsPersistentDisk: boolean;
  needsBackgroundWorker: boolean;
  needsDatabase: boolean;
  hasGitRemote: boolean;
  /** Providers the project already deploys to (reuse beats switching). */
  existing: ProviderId[];
  allowCardRequired: boolean;
  allowLocalTunnel: boolean;
}

export interface Recommendation {
  chosen?: ProviderId;
  ranked: Array<{ id: ProviderId; score: number; reasons: string[] }>;
  rejected: Array<{ id: ProviderId; reason: string }>;
}

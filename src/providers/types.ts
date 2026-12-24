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

/* ---------- DeployProvider: the single contract every hosting integration implements ---------- */

export type DeployState = "queued" | "building" | "live" | "failed" | "canceled" | "unknown";

export interface AuthResult {
  ok: boolean;
  /** Account/workspace label for display. Never contains the credential. */
  account?: string;
  detail: string;
}

export interface DeployContext {
  /** Directory of the service being deployed. */
  root: string;
  workspaceRoot?: string;
  logger: (message: string) => void;
  /** Environment to apply to the service (already filtered by env policy). Values are secrets. */
  env: Record<string, string>;
}

/** Provider-specific resolved settings returned by configure() and echoed back into deploy(). */
export interface ProviderConfig {
  serviceId?: string;
  serviceName: string;
  [key: string]: unknown;
}

export interface DeployHandle {
  serviceId: string;
  deployId?: string;
  [key: string]: unknown;
}

export interface DeployStatus {
  state: DeployState;
  /** Raw provider status string, for diagnostics. */
  raw?: string;
  detail?: string;
  /** Redacted build/deploy log excerpt when the deploy failed and logs were available. */
  logs?: string;
}

export interface DeployProvider {
  readonly id: ProviderId;
  /** Check that credentials work. Must never echo the credential. */
  verifyAuth(): Promise<AuthResult>;
  /** Create or locate the remote service and apply env vars. Idempotent. */
  configure(ctx: DeployContext): Promise<ProviderConfig>;
  /** Trigger a deployment and wait until it reaches a terminal state (or time out). */
  deploy(ctx: DeployContext, config: ProviderConfig): Promise<DeployHandle & { status: DeployStatus }>;
  status(handle: DeployHandle): Promise<DeployStatus>;
  /** Public URL of the deployed service, if known. */
  url(handle: DeployHandle): Promise<string | undefined>;
}

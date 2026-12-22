export type Domain = "source" | "config" | "dependency" | "infrastructure" | "external" | "unknown";

export type DiagCategory =
  | "typescript"
  | "bad-import"
  | "missing-module"
  | "missing-types"
  | "prisma-not-generated"
  | "missing-env"
  | "db-connection"
  | "migration-failed"
  | "peer-deps"
  | "lockfile-out-of-sync"
  | "node-engine"
  | "missing-script"
  | "wrong-root"
  | "port-binding"
  | "missing-build-output"
  | "wrong-output-dir"
  | "auth"
  | "billing"
  | "oom"
  | "build-failed"
  | "unknown";

export interface Diagnostic {
  /** Stable fingerprint: ignores line numbers so a shifted error is still "the same error". */
  id: string;
  category: DiagCategory;
  domain: Domain;
  message: string;
  file?: string;
  line?: number;
  column?: number;
  code?: string;
  module?: string;
  envVars?: string[];
  script?: string;
  excerpt: string;
  /** Set when no automated repair is allowed (needs credentials, money, or a destructive action). */
  blocker?: string;
}

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export type FileEdit =
  | { kind: "replace"; file: string; search: string; replace: string }
  | { kind: "create"; file: string; content: string }
  | { kind: "append"; file: string; content: string }
  | { kind: "json-set"; file: string; path: string[]; value: JsonValue };

export type RepairCommand =
  | { kind: "install"; packages: string[]; dev?: boolean; legacyPeerDeps?: boolean }
  | { kind: "prisma-generate" };

export interface RepairPlan {
  source: "deterministic" | "llm";
  title: string;
  diagnosisIds: string[];
  rootCause: string;
  explanation: string;
  edits: FileEdit[];
  commands: RepairCommand[];
  usage?: { inputTokens: number; outputTokens: number };
}

export interface ContextFile {
  path: string;
  content: string;
  reason: string;
  /** True when the content is only an excerpt. */
  partial?: boolean;
}

export interface ProjectFacts {
  framework: string;
  packageManager: "npm" | "pnpm" | "yarn";
  nodeVersion: string;
  scripts: Record<string, string>;
  dependencies: string[];
}

export interface AttemptSummary {
  attempt: number;
  title: string;
  fingerprint: string;
  outcome: AttemptOutcome;
  detail: string;
}

export type AttemptOutcome =
  | "resolved"
  | "partial"
  | "no-progress"
  | "regressed"
  | "rejected"
  | "failed-to-apply"
  | "declined";

export interface ModelRequest {
  diagnostics: Diagnostic[];
  files: ContextFile[];
  history: AttemptSummary[];
  project: ProjectFacts;
}

export interface ModelResponse {
  plan?: RepairPlan;
  error?: string;
  /** True when retrying cannot help (bad key, no credits): the engine stops instead of burning attempts. */
  fatal?: boolean;
  usage?: { inputTokens: number; outputTokens: number };
}

/** Provider-neutral AI interface. The repair engine never imports a vendor SDK. */
export interface RepairModel {
  readonly name: string;
  propose(request: ModelRequest): Promise<ModelResponse>;
}

export type RepairPhase =
  | "analyzing"
  | "diagnosing"
  | "planning"
  | "repairing"
  | "verifying"
  | "rolling-back"
  | "done";

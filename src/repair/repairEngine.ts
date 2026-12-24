import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { indexRepository, RepoIndex } from "../analysis/repoIndex";
import { CommandExecutor } from "../core/exec";
import { Redactor } from "../core/redact";
import { Checkpoint } from "./checkpoint";
import { buildRepairContext } from "./context";
import { proposeDeterministicPlans, staticCheck } from "./deterministic";
import { classifyOutput } from "./errorClassifier";
import { MetricsStore } from "./metrics";
import { DEFAULT_LIMITS, FileChange, formatChange, planEdits, reviewChanges, ReviewLimits, writeChanges } from "./patch";
import { allowedInstallNames, commandToArgv, packagesExistOnRegistry, validateCommand } from "./policy";
import { readPackageJson, readProjectFacts } from "./projectFacts";
import { AttemptOutcome, AttemptSummary, Diagnostic, ProjectFacts, RepairModel, RepairPhase, RepairPlan } from "./types";
import { buildVerifySteps, hasRealTestScript, runScriptArgv, runVerification, VerifyResult } from "./verifier";

export interface RepairOptions {
  root: string;
  executor: CommandExecutor;
  logger: (message: string) => void;
  model?: RepairModel;
  redactor?: Redactor;
  onPhase?: (phase: RepairPhase, detail?: string) => void;
  /** Ask the user before a risky change. Must resolve false to decline. */
  confirm?: (message: string, details: string[]) => Promise<boolean>;
  maxAttempts?: number;
  testMode?: "off" | "regression";
  /** Failure output from a cloud build, used in addition to the local build. */
  seedOutput?: string;
  /** Keys present in the project's .env files (names only). */
  envKeys?: string[];
  metrics?: MetricsStore;
  limits?: ReviewLimits;
  isCancelled?: () => boolean;
  buildTimeoutMs?: number;
  /** Start the built app on a free port (sanitized env) to verify port/start-script repairs. */
  runtimeSmoke?: boolean;
}

export interface AttemptRecord {
  attempt: number;
  title: string;
  source: RepairPlan["source"] | "none";
  outcome: AttemptOutcome;
  detail: string;
  files: string[];
  durationMs: number;
}

export type RepairStatus = "clean" | "repaired" | "blocked" | "failed" | "aborted" | "unverified";

export interface RepairReport {
  status: RepairStatus;
  attempts: AttemptRecord[];
  remaining: Diagnostic[];
  blockers: string[];
  notes: string[];
  filesChanged: string[];
  summary: string;
  usage: { inputTokens: number; outputTokens: number };
}

const CONFIG_FILES = /^(package\.json|\.npmrc|vercel\.json|tsconfig[^/]*\.json|nest-cli\.json)$/;
const LOCKS = ["package-lock.json", "yarn.lock", "pnpm-lock.yaml"];

function planFingerprint(plan: RepairPlan): string {
  return createHash("sha1").update(JSON.stringify({ e: plan.edits, c: plan.commands })).digest("hex").slice(0, 12);
}

function tsLike(diags: Diagnostic[]): number {
  return diags.filter((d) => d.category === "typescript" || d.category === "bad-import").length;
}

export async function runRepair(options: RepairOptions): Promise<RepairReport> {
  const started = Date.now();
  const redactor = options.redactor ?? new Redactor();
  const log = (message: string): void => options.logger(redactor.redact(message));
  const phase = (p: RepairPhase, detail?: string): void => options.onPhase?.(p, detail);
  const maxAttempts = Math.max(1, options.maxAttempts ?? 5);
  const limits = options.limits ?? DEFAULT_LIMITS;
  const root = options.root;
  const attempts: AttemptRecord[] = [];
  const history: AttemptSummary[] = [];
  const triedFingerprints = new Set<string>();
  const usage = { inputTokens: 0, outputTokens: 0 };
  const notes: string[] = [];
  const changedFiles = new Set<string>();
  const envKeys = new Set((options.envKeys ?? []).map((k) => k.toUpperCase()));
  let accepted = 0;
  let rolledBack = 0;
  let regressions = 0;

  const finish = async (status: RepairStatus, remaining: Diagnostic[], blockers: string[], summary: string): Promise<RepairReport> => {
    phase("done");
    await options.metrics?.record({
      at: new Date().toISOString(),
      attempts: attempts.length,
      accepted,
      rolledBack,
      regressions,
      durationMs: Date.now() - started,
      outcome: status,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens
    });
    return { status, attempts, remaining, blockers: [...new Set(blockers)], notes, filesChanged: [...changedFiles], summary, usage };
  };

  phase("analyzing");
  const facts: ProjectFacts = await readProjectFacts(root);
  let index: RepoIndex | undefined;
  try {
    index = await indexRepository(root);
    log(`[AI Deploy] Indexed ${index.files.size} source files (${index.routeCount} routes, ${index.entryPoints.length} entry points${index.truncated ? ", index truncated" : ""}).`);
  } catch {
    index = undefined;
  }

  const steps = await buildVerifySteps(root, facts);
  const onOutput = (chunk: string): void => {
    for (const line of chunk.split(/\r?\n/)) {
      if (line.trim()) {
        log(line);
      }
    }
  };
  const verify = async (): Promise<VerifyResult> => {
    phase("verifying", steps.map((s) => s.name).join(", "));
    return runVerification(root, steps, options.executor, onOutput, options.buildTimeoutMs);
  };

  // Make sure dependencies exist before judging the build.
  if (!(await fs.access(path.join(root, "node_modules")).then(() => true, () => false)) && (await readPackageJson(root))) {
    log("[AI Deploy] node_modules missing — installing dependencies first.");
    const argv = commandToArgv({ kind: "install", packages: [] }, facts.packageManager);
    const install = await options.executor.run(argv, { cwd: root, timeoutMs: 15 * 60 * 1000, onOutput });
    if (!install.success) {
      const diags = classifyOutput(install.output);
      log("[AI Deploy] Dependency installation failed.");
      return resolveInstallFailure(install.output, diags);
    }
  }

  async function resolveInstallFailure(output: string, diags: Diagnostic[]): Promise<RepairReport> {
    const blockers = diags.filter((d) => d.blocker).map((d) => d.blocker as string);
    const peers = diags.filter((d) => d.category === "peer-deps" || d.category === "lockfile-out-of-sync");
    if (peers.length === 0) {
      return finish("failed", diags, blockers, `Dependency installation failed: ${output.split("\n").slice(-3).join(" ").slice(0, 300)}`);
    }
    return finish("failed", diags, blockers, "Dependency installation failed with a resolvable conflict; rerun to repair it.");
  }

  let current = await verify();
  let seedDiags = options.seedOutput ? classifyOutput(options.seedOutput) : [];
  if (!current.verifiable) {
    const note = "Nothing to verify with: no build script or TypeScript config. AI Deploy will not claim success without a real check.";
    notes.push(note);
    log(`[AI Deploy] ${note}`);
    return finish("unverified", seedDiags, [], note);
  }
  if (current.ok && seedDiags.length === 0) {
    log("[AI Deploy] Local build passes — no repair needed.");
    return finish("clean", [], [], "Build verified: no errors.");
  }

  // Local env state: a missing variable that exists in .env is a host-sync matter, not a code repair.
  const triage = (diags: Diagnostic[]): { actionable: Diagnostic[]; blocked: Diagnostic[]; deferred: Diagnostic[] } => {
    const actionable: Diagnostic[] = [];
    const blocked: Diagnostic[] = [];
    const deferred: Diagnostic[] = [];
    for (const d of diags) {
      if (d.category === "missing-env") {
        const missing = (d.envVars ?? []).filter((v) => !envKeys.has(v));
        if (missing.length === 0) {
          deferred.push({ ...d, blocker: undefined });
        } else {
          blocked.push({ ...d, blocker: `Environment variable ${missing.join(", ")} has no value in your .env files. AI Deploy will not invent one — add it and redeploy.` });
        }
      } else if (d.blocker) {
        blocked.push(d);
      } else {
        actionable.push(d);
      }
    }
    return { actionable, blocked, deferred };
  };

  const mergeDiags = (a: Diagnostic[], b: Diagnostic[]): Diagnostic[] => {
    const map = new Map<string, Diagnostic>();
    [...a, ...b].forEach((d) => map.set(d.id, d));
    return [...map.values()];
  };

  let testBaseline: "unknown" | "pass" | "fail" | "none" = "unknown";
  const runTests = async (): Promise<boolean> => {
    const result = await options.executor.run(runScriptArgv(facts.packageManager, "test"), { cwd: root, timeoutMs: 5 * 60 * 1000, onOutput });
    return result.success;
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (options.isCancelled?.()) {
      return finish("aborted", current.diags, [], "Cancelled.");
    }

    // Seed diagnostics from the cloud that the local build cannot show are re-checked statically.
    const unresolvedSeed: Diagnostic[] = [];
    for (const d of seedDiags) {
      if (current.diags.some((c) => c.id === d.id) || !(await staticCheck(d, root, { smoke: options.runtimeSmoke })) || d.category === "missing-env" || d.blocker) {
        unresolvedSeed.push(d);
      }
    }
    seedDiags = unresolvedSeed;
    let active = mergeDiags(current.diags, seedDiags);
    if (!current.ok && active.length === 0) {
      active = classifyOutput(`${current.output}\nBuild failed`);
    }
    const { actionable, blocked, deferred } = triage(active);

    if (current.ok && actionable.length === 0 && blocked.length === 0) {
      if (deferred.length > 0) {
        notes.push(`Variables ${deferred.flatMap((d) => d.envVars ?? []).join(", ")} exist locally and will be synced to the host on deploy.`);
      }
      return finish("repaired", [], [], "Build verified after repair.");
    }
    if (actionable.length === 0) {
      const blockers = blocked.map((d) => d.blocker as string);
      log(`[AI Deploy] Genuine blocker: ${blockers[0]}`);
      return finish(blocked.length > 0 ? "blocked" : "failed", blocked, blockers, blockers[0] ?? "No actionable errors.");
    }

    phase("diagnosing", `${actionable.length} issue(s)`);
    log(`[AI Deploy] Attempt ${attempt}/${maxAttempts}: ${actionable.length} actionable issue(s):`);
    actionable.slice(0, 6).forEach((d) => log(`  • [${d.domain}/${d.category}] ${d.file ? `${d.file}${d.line ? `:${d.line}` : ""} — ` : ""}${d.message.slice(0, 160)}`));

    const attemptStart = Date.now();
    phase("planning");

    // 1) deterministic plans first, 2) the model.
    let plan: RepairPlan | undefined;
    for (const candidate of await proposeDeterministicPlans(actionable, { root, index })) {
      if (!triedFingerprints.has(planFingerprint(candidate))) {
        plan = candidate;
        break;
      }
    }
    if (!plan && options.model) {
      const files = await buildRepairContext(root, actionable, index, { redactor });
      log(`[AI Deploy] Asking ${options.model.name} with ${files.length} relevant file(s) (secrets redacted).`);
      const response = await options.model.propose({ diagnostics: actionable.slice(0, 8), files, history: history.map((h) => ({ ...h })), project: facts });
      usage.inputTokens += response.usage?.inputTokens ?? 0;
      usage.outputTokens += response.usage?.outputTokens ?? 0;
      if (response.plan) {
        plan = { ...response.plan, diagnosisIds: actionable.map((d) => d.id) };
      } else {
        const detail = response.error ?? "The model returned no plan.";
        log(`[AI Deploy] Model could not produce a plan: ${detail}`);
        if (response.fatal) {
          const why = `The AI model is unavailable (${detail}). Fix the API key/credits and rerun; no changes were made.`;
          attempts.push({ attempt, title: "AI model call", source: "llm", outcome: "rejected", detail, files: [], durationMs: Date.now() - attemptStart });
          return finish("blocked", actionable, [why], why);
        }
        history.push({ attempt, title: "model call", fingerprint: "-", outcome: "rejected", detail });
        attempts.push({ attempt, title: "AI model call", source: "llm", outcome: "rejected", detail, files: [], durationMs: Date.now() - attemptStart });
        continue;
      }
    }

    if (!plan) {
      const why = options.model
        ? "No safe repair could be derived for the remaining errors."
        : "These errors need source-level changes and no AI model is configured (set an API key via “AI Deploy: Set AI API Key”).";
      log(`[AI Deploy] ${why}`);
      attempts.push({ attempt, title: "no plan", source: "none", outcome: "no-progress", detail: why, files: [], durationMs: Date.now() - attemptStart });
      return finish("blocked", actionable, [why], why);
    }

    if (plan.edits.length === 0 && plan.commands.length === 0) {
      const why = `Not fixable by a code change: ${plan.rootCause}`;
      log(`[AI Deploy] ${why}`);
      attempts.push({ attempt, title: plan.title, source: plan.source, outcome: "no-progress", detail: why, files: [], durationMs: Date.now() - attemptStart });
      return finish("blocked", actionable, [why], why);
    }

    const fingerprint = planFingerprint(plan);
    if (triedFingerprints.has(fingerprint)) {
      const reason = "This plan was already tried and did not hold; a different approach is required.";
      log(`[AI Deploy] Plan rejected: ${reason}`);
      history.push({ attempt, title: plan.title, fingerprint, outcome: "rejected", detail: reason });
      attempts.push({ attempt, title: plan.title, source: plan.source, outcome: "rejected", detail: reason, files: [], durationMs: Date.now() - attemptStart });
      continue;
    }
    triedFingerprints.add(fingerprint);
    log(`[AI Deploy] Plan (${plan.source}): ${plan.title}`);
    log(`[AI Deploy]   Root cause: ${plan.rootCause}`);

    const record = (outcome: AttemptOutcome, detail: string, files: string[] = []): void => {
      history.push({ attempt, title: plan?.title ?? "", fingerprint, outcome, detail });
      attempts.push({ attempt, title: plan?.title ?? "", source: plan?.source ?? "none", outcome, detail, files, durationMs: Date.now() - attemptStart });
    };

    // ---- validate commands & edits BEFORE touching anything
    const allowed = allowedInstallNames(actionable);
    const badCommand = plan.commands.map((c) => validateCommand(c, allowed)).find((r) => !r.ok);
    if (badCommand && !badCommand.ok) {
      log(`[AI Deploy] Plan rejected: ${badCommand.reason}`);
      record("rejected", badCommand.reason);
      continue;
    }
    const toInstall = plan.commands.flatMap((c) => (c.kind === "install" ? c.packages : []));
    if (toInstall.length > 0) {
      const exists = await packagesExistOnRegistry(options.executor, root, toInstall);
      if (!exists.ok) {
        const reason = `Package(s) not found on the npm registry: ${exists.missing.join(", ")}.`;
        log(`[AI Deploy] Plan rejected: ${reason}`);
        record("rejected", reason);
        continue;
      }
    }

    let changes: FileChange[] = [];
    try {
      changes = await planEdits(root, plan.edits);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log(`[AI Deploy] Plan could not be applied: ${reason}`);
      record("failed-to-apply", reason);
      continue;
    }
    const review = reviewChanges(changes, limits);
    if (!review.ok) {
      log(`[AI Deploy] Plan rejected by safety review:\n  - ${review.violations.join("\n  - ")}`);
      record("rejected", review.violations.join(" | "));
      continue;
    }

    if (changes.length > 0) {
      log(`[AI Deploy] Diff (+${review.stats.added} -${review.stats.removed}):`);
      changes.forEach((c) => log(formatChange(c)));
    }

    if (review.needsApproval.length > 0) {
      const approved = (await options.confirm?.(`AI Deploy wants to apply "${plan.title}", which needs your approval.`, review.needsApproval)) ?? false;
      if (!approved) {
        log("[AI Deploy] Change declined — not applied.");
        record("declined", review.needsApproval.join(" | "));
        return finish("blocked", actionable, ["A security-sensitive change needs your approval."], "Declined: security-sensitive change requires approval.");
      }
    }

    // ---- optional test baseline for source edits
    const touchesSource = changes.some((c) => !CONFIG_FILES.test(path.posix.basename(c.file)));
    if (options.testMode === "regression" && touchesSource && testBaseline === "unknown") {
      if (hasRealTestScript(facts.scripts)) {
        log("[AI Deploy] Capturing test baseline before changing source…");
        testBaseline = (await runTests()) ? "pass" : "fail";
        log(`[AI Deploy] Test baseline: ${testBaseline === "pass" ? "passing" : "already failing — regression check disabled"}`);
      } else {
        testBaseline = "none";
      }
    }

    // ---- checkpoint → modify
    phase("repairing", plan.title);
    const checkpoint = await Checkpoint.create(root, `${Date.now()}-${attempt}`, [
      ...changes.map((c) => c.file),
      ...(plan.commands.length > 0 ? ["package.json", ...LOCKS, ".npmrc"] : [])
    ]);
    const rollback = async (reason: string): Promise<void> => {
      phase("rolling-back", reason);
      const restored = await checkpoint.restore();
      rolledBack += 1;
      log(`[AI Deploy] Rolled back ${restored.length} file(s): ${reason}`);
    };

    let applyFailure: string | undefined;
    try {
      await writeChanges(root, changes);
      for (const command of plan.commands) {
        const argv = commandToArgv(command, facts.packageManager);
        log(`[AI Deploy] $ ${argv.join(" ")}`);
        const result = await options.executor.run(argv, { cwd: root, timeoutMs: 15 * 60 * 1000, onOutput });
        if (!result.success) {
          applyFailure = `Command failed: ${result.output.split("\n").slice(-2).join(" ").slice(0, 200)}`;
          break;
        }
      }
    } catch (error) {
      applyFailure = error instanceof Error ? error.message : String(error);
    }
    if (applyFailure !== undefined) {
      await rollback("could not apply");
      record("failed-to-apply", applyFailure);
      continue;
    }

    // ---- verify with the real toolchain
    const after = await verify();
    const touched = new Set(await checkpoint.changedFiles());
    const targetIds = new Set(plan.diagnosisIds);
    const beforeIds = new Set(active.map((d) => d.id));
    const afterIds = new Set(after.diags.map((d) => d.id));

    let resolvedTargets = 0;
    for (const d of active.filter((a) => targetIds.has(a.id))) {
      if (!afterIds.has(d.id) && (await staticCheck(d, root, { smoke: options.runtimeSmoke }))) {
        resolvedTargets += 1;
      }
    }
    const newDiags = after.diags.filter((d) => !beforeIds.has(d.id));
    const causedByUs = newDiags.filter((d) => !d.file || touched.has(d.file.replace(/\\/g, "/")) || [...touched].some((t) => d.file?.replace(/\\/g, "/").endsWith(t)));
    let outcome: AttemptOutcome;
    let detail: string;

    if (after.ok) {
      outcome = "resolved";
      detail = "Build verified.";
    } else if (resolvedTargets === 0) {
      outcome = "no-progress";
      detail = `Original error still present: ${after.diags[0]?.message ?? after.output.split("\n").slice(-1)[0] ?? ""}`.slice(0, 300);
    } else if (causedByUs.length > 0 || tsLike(after.diags) > tsLike(active)) {
      outcome = "regressed";
      detail = `Fixed ${resolvedTargets} error(s) but introduced: ${(causedByUs[0] ?? newDiags[0])?.message ?? "more errors"}`.slice(0, 300);
    } else {
      outcome = "partial";
      detail = `Fixed ${resolvedTargets} error(s); ${newDiags.length} newly visible issue(s) remain.`;
    }

    if ((outcome === "resolved" || outcome === "partial") && testBaseline === "pass" && touchesSource) {
      log("[AI Deploy] Re-running tests to check for regressions…");
      if (!(await runTests())) {
        outcome = "regressed";
        detail = "The repair broke tests that passed before.";
      }
    }

    if (outcome === "resolved" || outcome === "partial") {
      accepted += 1;
      [...touched].forEach((f) => changedFiles.add(f));
      log(`[AI Deploy] ✔ Repair accepted (${outcome}): ${detail}`);
      record(outcome, detail, [...touched]);
      current = after;
      continue;
    }

    if (outcome === "regressed") {
      regressions += 1;
    }
    log(`[AI Deploy] ✘ Repair did not hold (${outcome}): ${detail}`);
    await rollback(outcome);
    record(outcome, detail, [...touched]);
    // `current` stays as the pre-repair state because the checkpoint restored it.
  }

  const final = await verify();
  const remaining = mergeDiags(final.diags, seedDiags);
  if (final.ok && (await Promise.all(seedDiags.map((d) => staticCheck(d, root, { smoke: options.runtimeSmoke })))).every(Boolean)) {
    return finish("repaired", [], [], "Build verified after repair.");
  }
  const { blocked } = triage(remaining);
  return finish(
    "failed",
    remaining,
    blocked.map((d) => d.blocker as string),
    `Stopped after ${maxAttempts} attempts; ${remaining.length} issue(s) remain. Every unsuccessful change was rolled back.`
  );
}

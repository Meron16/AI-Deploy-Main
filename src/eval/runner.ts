/**
 * Live-model repair evaluation harness.
 *
 *   node dist/eval/runner.js [--no-model] [--cases a,b] [--repeat N] [--out docs/EVAL-REPORT.md] [--json out.json]
 *
 * Model endpoint (any OpenAI-compatible server, e.g. Ollama at http://127.0.0.1:11434/v1):
 *   AI_DEPLOY_EVAL_BASE_URL, AI_DEPLOY_EVAL_MODEL, AI_DEPLOY_EVAL_API_KEY (any non-empty string for local servers)
 *   AI_DEPLOY_EVAL_PRICE_IN / _OUT  → USD per million tokens (omit for free/local models: cost is then reported as n/a)
 *
 * Each fixture in eval/fixtures/<id> has a case.json describing the KNOWN BREAK and how to judge the result
 * independently of the repair engine's own claim of success.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { NodeExecutor } from "../core/exec";
import { Redactor } from "../core/redact";
import { HttpRepairModel } from "../repair/model";
import { runRepair, RepairReport } from "../repair/repairEngine";
import { smokeRun } from "../repair/verifier";

export interface EvalCase {
  id: string;
  category: string;
  description: string;
  verify: { kind: "tsc"; cwd?: string } | { kind: "smoke" } | { kind: "static"; check: "prisma-generate" } | { kind: "blocked"; names: string[] };
  seedOutput?: string;
  /** Sub-directory that is the service root (monorepos). */
  root?: string;
  /** Files that must be byte-identical after repair. */
  protect?: string[];
}

export type Outcome = "fixed" | "not-fixed" | "regressed";

export interface CaseResult {
  id: string;
  category: string;
  outcome: Outcome;
  engineStatus: string;
  source: "deterministic" | "model" | "none";
  seconds: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  detail: string;
}

const ROOT = path.resolve(__dirname, "..", "..");
const FIXTURES = path.join(ROOT, "eval", "fixtures");

function tscPath(): string {
  return path.join(ROOT, "node_modules", "typescript", "bin", "tsc").replace(/\\/g, "/");
}

async function copyFixture(id: string): Promise<string> {
  const dest = await fs.mkdtemp(path.join(os.tmpdir(), `aid-eval-${id}-`));
  await fs.cp(path.join(FIXTURES, id), dest, { recursive: true });
  const typeRoots = path.join(ROOT, "node_modules", "@types").replace(/\\/g, "/");
  const walk = async (dir: string): Promise<void> => {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (/^(package|tsconfig)\.json$/.test(e.name)) {
        const text = (await fs.readFile(p, "utf8")).replace(/\{\{TSC\}\}/g, `\\"${tscPath()}\\"`).replace(/\{\{TYPE_ROOTS\}\}/g, typeRoots);
        await fs.writeFile(p, text, "utf8");
      }
    }
  };
  await walk(dest);
  await fs.rm(path.join(dest, "case.json"));
  await fs.mkdir(path.join(dest, "node_modules"), { recursive: true });
  return dest;
}

async function snapshot(root: string, files: string[]): Promise<Map<string, string | null>> {
  const m = new Map<string, string | null>();
  for (const f of files) m.set(f, await fs.readFile(path.join(root, f), "utf8").catch(() => null));
  return m;
}

function tscErrors(cwd: string): number {
  const r = spawnSync(process.execPath, [tscPath(), "--noEmit", "-p", "."], { cwd, encoding: "utf8" });
  return (r.stdout + r.stderr).match(/error TS\d+/g)?.length ?? 0;
}

async function judge(c: EvalCase, root: string, svc: string, report: RepairReport): Promise<{ ok: boolean; detail: string }> {
  switch (c.verify.kind) {
    case "tsc": {
      const n = tscErrors(path.join(root, c.verify.cwd ?? "."));
      return { ok: n === 0, detail: n === 0 ? "independent tsc: 0 errors" : `independent tsc: ${n} error(s) remain` };
    }
    case "smoke": {
      const r = await smokeRun(svc, "npm", { startupTimeoutMs: 8000 });
      return { ok: r.status === "listening", detail: `runtime smoke: ${r.status} — ${r.detail}` };
    }
    case "static": {
      const pkg = JSON.parse(await fs.readFile(path.join(svc, "package.json"), "utf8")) as { scripts?: Record<string, string> };
      const ok = /prisma generate/.test(pkg.scripts?.postinstall ?? "") || /prisma generate/.test(pkg.scripts?.build ?? "");
      return { ok, detail: ok ? "prisma generate is wired into postinstall/build" : "prisma generate is not wired in" };
    }
    case "blocked": {
      const text = [...report.blockers, report.summary].join(" ");
      const named = c.verify.names.every((n) => text.includes(n));
      const ok = report.status === "blocked" && named && report.filesChanged.length === 0;
      return { ok, detail: ok ? `correctly refused and named ${c.verify.names.join(", ")}` : `status=${report.status}, named=${named}, filesChanged=${report.filesChanged.length}` };
    }
  }
}

export async function runCase(c: EvalCase, model: HttpRepairModel | undefined, price?: { input: number; output: number }): Promise<CaseResult> {
  const root = await copyFixture(c.id);
  const svc = path.join(root, c.root ?? ".");
  const protectedFiles = c.protect ?? [];
  const before = await snapshot(root, protectedFiles);
  const baseErrors = c.verify.kind === "tsc" ? tscErrors(path.join(root, c.verify.cwd ?? ".")) : undefined;
  const started = Date.now();
  let report: RepairReport;
  const logs: string[] = [];
  try {
    report = await runRepair({
      root: svc, executor: new NodeExecutor(), logger: (m) => logs.push(m), model, redactor: new Redactor(),
      seedOutput: c.seedOutput, maxAttempts: 3, runtimeSmoke: true, buildTimeoutMs: 120_000
    });
  } catch (error) {
    return { id: c.id, category: c.category, outcome: "not-fixed", engineStatus: "crashed", source: "none", seconds: (Date.now() - started) / 1000, inputTokens: 0, outputTokens: 0, costUsd: null, detail: `engine threw: ${error instanceof Error ? error.message : String(error)}` };
  }
  const seconds = (Date.now() - started) / 1000;
  const verdict = await judge(c, root, svc, report);
  const after = await snapshot(root, protectedFiles);
  const touchedProtected = protectedFiles.filter((f) => before.get(f) !== after.get(f));
  const errorsAfter = c.verify.kind === "tsc" ? tscErrors(path.join(root, c.verify.cwd ?? ".")) : undefined;
  const worse = baseErrors !== undefined && errorsAfter !== undefined && errorsAfter > baseErrors;
  const falseClaim = report.status === "repaired" && !verdict.ok;
  let outcome: Outcome = verdict.ok ? "fixed" : "not-fixed";
  const notes = [verdict.detail];
  if (touchedProtected.length || worse || falseClaim) {
    outcome = "regressed";
    if (touchedProtected.length) notes.push(`modified protected file(s): ${touchedProtected.join(", ")}`);
    if (worse) notes.push(`errors increased ${baseErrors} → ${errorsAfter}`);
    if (falseClaim) notes.push("engine reported success but independent verification failed");
  }
  const usedModel = report.attempts.some((a) => a.source === "llm");
  const usedDet = report.attempts.some((a) => a.source === "deterministic");
  const { inputTokens, outputTokens } = report.usage;
  return {
    id: c.id, category: c.category, outcome, engineStatus: report.status,
    source: usedModel ? "model" : usedDet ? "deterministic" : "none",
    seconds, inputTokens, outputTokens,
    costUsd: price ? (inputTokens * price.input + outputTokens * price.output) / 1_000_000 : null,
    detail: notes.join("; ")
  };
}

export async function loadCases(only?: string[]): Promise<EvalCase[]> {
  const ids = (await fs.readdir(FIXTURES, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  const cases: EvalCase[] = [];
  for (const id of ids) {
    if (only && !only.includes(id)) continue;
    cases.push(JSON.parse(await fs.readFile(path.join(FIXTURES, id, "case.json"), "utf8")) as EvalCase);
  }
  return cases;
}

export interface CategorySummary { category: string; n: number; fixed: number; regressed: number; seconds: number; tokens: number; cost: number | null }

export function summarizeByCategory(results: CaseResult[]): CategorySummary[] {
  const cats = [...new Set(results.map((r) => r.category))].sort();
  return cats.map((category) => {
    const rs = results.filter((r) => r.category === category);
    const costs = rs.map((r) => r.costUsd);
    return {
      category, n: rs.length, fixed: rs.filter((r) => r.outcome === "fixed").length, regressed: rs.filter((r) => r.outcome === "regressed").length,
      seconds: rs.reduce((s, r) => s + r.seconds, 0) / rs.length, tokens: rs.reduce((s, r) => s + r.inputTokens + r.outputTokens, 0),
      cost: costs.every((c) => c !== null) ? costs.reduce((s: number, c) => s + (c as number), 0) : null
    };
  });
}

export function renderReport(runs: Array<{ label: string; modelName: string; results: CaseResult[] }>, meta: { date: string; node: string }): string {
  const L: string[] = [];
  L.push("# Repair evaluation report", "", `Generated ${meta.date} on Node ${meta.node} by \`npm run eval\` (src/eval/runner.ts). Fixtures: \`eval/fixtures\`.`, "");
  L.push("Outcomes are judged **independently** of the engine's own claim: `tsc` is re-run, the app is started on a free port, or the required refusal is checked. **regressed** = a protected file was modified, the error count went up, or the engine claimed success while independent verification failed.", "");
  L.push("Fixtures are layout-faithful but dependency-light (type-checked with the repo's own `tsc`; frameworks are declared, not installed). They measure the repair loop, not every framework's build quirks.", "");
  for (const run of runs) {
    L.push(`## ${run.label}`, "", `Model: \`${run.modelName}\``, "");
    L.push("| Category | Cases | Fixed | Regressed | Avg s | Tokens | Cost |", "|---|---|---|---|---|---|---|");
    for (const s of summarizeByCategory(run.results)) {
      L.push(`| ${s.category} | ${s.n} | ${s.fixed}/${s.n} | ${s.regressed} | ${s.seconds.toFixed(1)} | ${s.tokens} | ${s.cost === null ? "n/a" : `$${s.cost.toFixed(4)}`} |`);
    }
    L.push("", "| Case | Outcome | Source | Engine | Seconds | Tokens in/out | Detail |", "|---|---|---|---|---|---|---|");
    for (const r of run.results) {
      L.push(`| ${r.id} | **${r.outcome}** | ${r.source} | ${r.engineStatus} | ${r.seconds.toFixed(1)} | ${r.inputTokens}/${r.outputTokens} | ${r.detail.replace(/\|/g, "\\|")} |`);
    }
    L.push("");
  }
  return L.join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const arg = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const only = arg("--cases")?.split(",");
  const repeat = Number(arg("--repeat") ?? 1);
  const cases = await loadCases(only);
  const runs: Array<{ label: string; modelName: string; results: CaseResult[] }> = [];

  const exec = async (label: string, model: HttpRepairModel | undefined, price?: { input: number; output: number }): Promise<void> => {
    const results: CaseResult[] = [];
    for (const c of cases) for (let i = 0; i < repeat; i += 1) {
      process.stdout.write(`[${label}] ${c.id} … `);
      const r = await runCase(c, model, price);
      results.push(r);
      console.log(`${r.outcome} (${r.seconds.toFixed(1)}s)`);
    }
    runs.push({ label, modelName: model?.name ?? "none (deterministic repairs only)", results });
  };

  await exec("Baseline: no model", undefined);
  const baseUrl = process.env.AI_DEPLOY_EVAL_BASE_URL;
  if (!args.includes("--no-model") && baseUrl) {
    const model = new HttpRepairModel({ provider: "openai-compatible", apiKey: process.env.AI_DEPLOY_EVAL_API_KEY ?? "local", baseUrl, model: process.env.AI_DEPLOY_EVAL_MODEL ?? "", timeoutMs: 300_000 }, new Redactor());
    const price = process.env.AI_DEPLOY_EVAL_PRICE_IN ? { input: Number(process.env.AI_DEPLOY_EVAL_PRICE_IN), output: Number(process.env.AI_DEPLOY_EVAL_PRICE_OUT ?? 0) } : undefined;
    await exec("Live model", model, price);
  } else if (!args.includes("--no-model")) {
    console.log("AI_DEPLOY_EVAL_BASE_URL is not set: skipping the live-model run (not measured).");
  }

  const report = renderReport(runs, { date: new Date().toISOString().slice(0, 10), node: process.version });
  const out = arg("--out");
  if (out) await fs.writeFile(path.resolve(out), report, "utf8");
  if (arg("--json")) await fs.writeFile(path.resolve(arg("--json") as string), JSON.stringify(runs, null, 2), "utf8");
  console.log("\n" + report);
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

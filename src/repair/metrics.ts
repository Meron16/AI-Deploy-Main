import * as fs from "node:fs/promises";
import * as path from "node:path";

export interface SessionMetric {
  at: string;
  attempts: number;
  accepted: number;
  rolledBack: number;
  regressions: number;
  durationMs: number;
  outcome: "clean" | "repaired" | "blocked" | "failed" | "aborted" | "unverified";
  inputTokens: number;
  outputTokens: number;
}

export interface MetricsSummary {
  sessions: number;
  repairSuccessRate: number | null;
  repairFailureRate: number | null;
  regressionRate: number | null;
  avgRepairSeconds: number | null;
  totalTokens: number;
  estimatedCostUsd: number | null;
}

/** Local-only metrics (never uploaded). Cost is computed only when the user supplies token prices. */
export class MetricsStore {
  constructor(private readonly root: string, private readonly pricePerMillion?: { input: number; output: number }) {}

  private get file(): string {
    return path.join(this.root, ".ai-deploy", "metrics.json");
  }

  async load(): Promise<SessionMetric[]> {
    try {
      return JSON.parse(await fs.readFile(this.file, "utf8")) as SessionMetric[];
    } catch {
      return [];
    }
  }

  async record(metric: SessionMetric): Promise<void> {
    try {
      const all = await this.load();
      all.push(metric);
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(path.join(this.root, ".ai-deploy", ".gitignore"), "*\n", "utf8");
      await fs.writeFile(this.file, JSON.stringify(all.slice(-500), null, 2), "utf8");
    } catch {
      // metrics must never break a deploy
    }
  }

  async summary(): Promise<MetricsSummary> {
    return summarize(await this.load(), this.pricePerMillion);
  }
}

export function summarize(all: SessionMetric[], price?: { input: number; output: number }): MetricsSummary {
  const repairs = all.filter((m) => m.outcome !== "clean");
  const ok = repairs.filter((m) => m.outcome === "repaired");
  const attempts = all.reduce((s, m) => s + m.attempts, 0);
  const tokensIn = all.reduce((s, m) => s + m.inputTokens, 0);
  const tokensOut = all.reduce((s, m) => s + m.outputTokens, 0);
  return {
    sessions: all.length,
    repairSuccessRate: repairs.length ? ok.length / repairs.length : null,
    repairFailureRate: repairs.length ? repairs.filter((m) => m.outcome === "failed" || m.outcome === "blocked").length / repairs.length : null,
    regressionRate: attempts ? all.reduce((s, m) => s + m.regressions, 0) / attempts : null,
    avgRepairSeconds: ok.length ? ok.reduce((s, m) => s + m.durationMs, 0) / ok.length / 1000 : null,
    totalTokens: tokensIn + tokensOut,
    estimatedCostUsd: price ? (tokensIn * price.input + tokensOut * price.output) / 1_000_000 : null
  };
}

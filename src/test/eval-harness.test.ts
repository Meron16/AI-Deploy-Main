import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCases, renderReport, summarizeByCategory, CaseResult } from "../eval/runner";

test("EVAL: every fixture declares a category, a known break and an independent verifier", async () => {
  const cases = await loadCases();
  assert.deepEqual(cases.map((c) => c.id).sort(), ["bad-start-script", "express-api", "missing-env", "monorepo-workspace", "nest-dto", "next-app", "prisma-client", "vite-react", "wrong-port"]);
  for (const c of cases) {
    assert.ok(c.category && c.description && c.verify.kind, c.id);
  }
});

test("EVAL: results are summarised per category, never as one headline number", () => {
  const r = (id: string, category: string, outcome: CaseResult["outcome"]): CaseResult => ({ id, category, outcome, engineStatus: "x", source: "none", seconds: 2, inputTokens: 10, outputTokens: 5, costUsd: null, detail: "d" });
  const s = summarizeByCategory([r("a", "backend", "fixed"), r("b", "backend", "regressed"), r("c", "config", "fixed")]);
  assert.deepEqual(s.map((x) => [x.category, x.n, x.fixed, x.regressed, x.cost]), [["backend", 2, 1, 1, null], ["config", 1, 1, 0, null]]);
  const md = renderReport([{ label: "L", modelName: "m", results: [r("a", "backend", "fixed")] }], { date: "2026-12-22", node: "v22" });
  assert.match(md, /\| backend \| 1 \| 1\/1 \| 0 \|/);
  assert.ok(!/headline|overall/i.test(md.replace(/never as one headline/g, "")));
});

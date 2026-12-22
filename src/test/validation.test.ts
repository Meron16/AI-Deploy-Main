import "./vscodeStub";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { proposeDeterministicPlans } from "../repair/deterministic";
import { classifyOutput } from "../repair/errorClassifier";
import { fail, makeProject, MockExecutor, ok } from "./helpers";
import { detectProjectType } from "../services/projectDetector";
import { validateProject } from "../services/validation";

const exec = (buildResult = ok()): MockExecutor =>
  new MockExecutor((argv) => {
    const line = argv.join(" ");
    if (line.startsWith("git remote get-url")) return ok("https://github.com/u/r.git");
    if (line.startsWith("git ls-files")) return fail("not tracked");
    return buildResult;
  });

test("detection + validation: React/Vite + NestJS/Prisma monorepo with a leaking frontend secret and a failing build", async () => {
  const root = await makeProject({
    ".gitignore": "node_modules\n",
    "backend/package.json": JSON.stringify({ name: "api", scripts: { build: "nest build" }, dependencies: { "@nestjs/core": "10", "@prisma/client": "5", pg: "8" } }),
    "backend/src/main.ts": "async function b(){ await app.listen(3000); const s = process.env.JWT_SECRET; const d = process.env.DATABASE_URL; }",
    "backend/prisma/schema.prisma": "model User { id Int @id }\nmodel Post { id Int @id }",
    "backend/.env": "DATABASE_URL=postgres://u:p@h/d\n",
    "frontend/package.json": JSON.stringify({ name: "web", scripts: { build: "vite build" }, dependencies: { react: "18" }, devDependencies: { vite: "5" } }),
    "frontend/src/api.ts": "export const u = import.meta.env.VITE_API_URL; export const s = import.meta.env.VITE_JWT_SECRET;",
    "frontend/.env": "VITE_JWT_SECRET=abc123456\n"
  });
  await fs.mkdir(path.join(root, "backend", "node_modules"));
  await fs.mkdir(path.join(root, "frontend", "node_modules"));
  const detection = await detectProjectType(root);
  assert.equal(detection.projectType, "fullstack");
  assert.equal(detection.layout.kind, "monorepo");
  const report = await validateProject(root, detection, exec(fail("src/main.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.")), { allowPaid: false, runBuild: true });
  const text = report.findings.map((f) => `${f.level}|${f.area}|${f.message}`).join("\n");
  assert.match(text, /Prisma schema with 2 model/);
  assert.match(text, /hard-coded port/);
  assert.match(text, /error\|environment\|VITE_JWT_SECRET/, "frontend secret exposure is an error");
  assert.match(text, /JWT_SECRET but no \.env/, "missing backend variable is reported by NAME only");
  assert.match(text, /not listed in \.gitignore/);
  assert.ok(!text.includes("postgres://"), "validation never prints values");
  assert.match(text, /Local build fails.*TS2322|backend\|.*TS2322/s);
  assert.equal(report.ok, false);
  assert.equal(report.services.find((s) => s.label === "backend")?.recommendation.chosen, "render");
  assert.equal(report.services.find((s) => s.label === "frontend")?.recommendation.chosen, "vercel");
});

test("detection: Next.js, Vite, Express and npm-workspace single projects", async () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ dependencies: { next: "14", react: "18" } }, "next"],
    [{ devDependencies: { vite: "5" }, dependencies: { react: "18" } }, "vite"],
    [{ dependencies: { express: "4" } }, "node"],
    [{ dependencies: { "@nestjs/core": "10" } }, "node"]
  ];
  for (const [pkg, expected] of cases) {
    const root = await makeProject({ "package.json": JSON.stringify({ name: "x", scripts: { build: "b" }, ...pkg }) });
    assert.equal((await detectProjectType(root)).projectType, expected, JSON.stringify(pkg));
  }
});

test("deterministic: wrong Vercel output dir is fixed only when the build really produced another directory", async () => {
  const root = await makeProject({ "package.json": "{}", "build/index.html": "<html>" });
  const diags = classifyOutput('Error: No Output Directory named "dist" found after the Build completed.');
  const [plan] = await proposeDeterministicPlans(diags, { root });
  assert.equal(plan.edits[0].kind, "create");
  const created = plan.edits[0] as { content: string };
  assert.equal(JSON.parse(created.content).outputDirectory, "build");
  const none = await makeProject({ "package.json": "{}" });
  assert.equal((await proposeDeterministicPlans(diags, { root: none })).length, 0, "no guess when nothing was built");
});

test("deterministic: peer-dependency conflict persists legacy-peer-deps in .npmrc (reversible, minimal)", async () => {
  const root = await makeProject({ "package.json": "{}" });
  const [plan] = await proposeDeterministicPlans(classifyOutput("npm error code ERESOLVE\nnpm error ERESOLVE unable to resolve dependency tree"), { root });
  assert.deepEqual(plan.edits, [{ kind: "append", file: ".npmrc", content: "legacy-peer-deps=true\n" }]);
  assert.deepEqual(plan.commands, [{ kind: "install", packages: [], legacyPeerDeps: true }]);
});

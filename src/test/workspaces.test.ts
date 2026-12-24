import assert from "node:assert/strict";
import { test } from "node:test";
import { indexRepository } from "../analysis/repoIndex";
import { parsePnpmWorkspaceYaml, resolveWorkspaces } from "../analysis/workspaces";
import { detectProjectType } from "../services/projectDetector";
import { makeProject } from "./helpers";

const j = (o: unknown): string => JSON.stringify(o);

const files = (rootPkg: Record<string, unknown>, extra: Record<string, string> = {}): Record<string, string> => ({
  "package.json": j({ name: "mono", private: true, ...rootPkg }),
  // deliberately NOT named backend/frontend/api/web
  "apps/orders/package.json": j({ name: "@acme/orders", scripts: { build: "tsc", start: "node dist/main.js" }, dependencies: { express: "4", "@acme/shared": "*" } }),
  "apps/orders/src/main.ts": "import { x } from '@acme/shared';\nimport express from 'express';\nconst app = express();\napp.get('/h', (_q, r) => r.send(x));\napp.listen(process.env.PORT);\n",
  "apps/storefront/package.json": j({ name: "@acme/storefront", scripts: { build: "vite build", dev: "vite" }, dependencies: { react: "18" }, devDependencies: { vite: "5" } }),
  "apps/storefront/index.html": "<div id=root></div>",
  "apps/storefront/src/App.tsx": "export const App = () => <div/>;",
  "packages/shared/package.json": j({ name: "@acme/shared", main: "index.js" }),
  "packages/shared/index.js": "exports.x = 1;",
  ...extra
});

test("WORKSPACES: npm workspaces resolve to classified services regardless of folder names; shared lib excluded", async () => {
  const root = await makeProject(files({ workspaces: ["apps/*", "packages/*"] }, { "turbo.json": "{}" }));
  const ws = await resolveWorkspaces(root);
  assert.equal(ws.tool, "npm");
  assert.deepEqual(ws.orchestrators, ["turbo"]);
  assert.deepEqual(ws.packages.map((p) => p.relDir), ["apps/orders", "apps/storefront", "packages/shared"]);
  assert.equal(ws.backend?.name, "@acme/orders");
  assert.equal(ws.frontend?.name, "@acme/storefront");
  assert.deepEqual(ws.libraries.map((p) => p.name), ["@acme/shared"]);
});

test("WORKSPACES: pnpm-workspace.yaml (with negation) and yarn { packages } form and nx marker", async () => {
  assert.deepEqual(parsePnpmWorkspaceYaml("packages:\n  - 'apps/*'\n  - \"packages/*\" # shared\n  - '!apps/legacy'\nother: x\n"), ["apps/*", "packages/*", "!apps/legacy"]);
  const pnpm = await makeProject(files({}, { "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n  - '!apps/storefront'\n", "nx.json": "{}" }));
  const a = await resolveWorkspaces(pnpm);
  assert.equal(a.tool, "pnpm");
  assert.deepEqual(a.orchestrators, ["nx"]);
  assert.deepEqual(a.packages.map((p) => p.name), ["@acme/orders"]);
  assert.equal(a.frontend, undefined);
  const yarn = await makeProject(files({ workspaces: { packages: ["apps/*"] } }, { "yarn.lock": "" }));
  assert.equal((await resolveWorkspaces(yarn)).tool, "yarn");
});

test("WORKSPACES: detectProjectType falls back to workspaces → monorepo layout with real per-service roots", async () => {
  const root = await makeProject(files({ workspaces: ["apps/*", "packages/*"] }));
  const det = await detectProjectType(root);
  assert.equal(det.layout.kind, "monorepo");
  assert.match(det.layout.backendRoot ?? "", /apps[\\/]orders$/);
  assert.match(det.layout.frontendRoot ?? "", /apps[\\/]storefront$/);
  assert.equal(det.projectType, "fullstack");
});

test("WORKSPACES: repo index records imports of sibling workspace packages instead of treating them as missing npm deps", async () => {
  const root = await makeProject(files({ workspaces: ["apps/*", "packages/*"] }));
  const ws = await resolveWorkspaces(root);
  const index = await indexRepository(ws.backend!.dir, { workspacePackageNames: ws.packages.map((p) => p.name) });
  assert.deepEqual([...index.workspaceDeps.keys()], ["@acme/shared"]);
  assert.deepEqual([...(index.workspaceDeps.get("@acme/shared") ?? [])], ["src/main.ts"]);
  const imp = index.files.get("src/main.ts")?.imports.find((i) => i.spec === "@acme/shared");
  assert.equal(imp?.workspacePackage, "@acme/shared");
});

test("WORKSPACES: a plain single-package repo reports tool 'none' and no services", async () => {
  const root = await makeProject({ "package.json": j({ name: "solo", dependencies: { express: "4" } }) });
  const ws = await resolveWorkspaces(root);
  assert.equal(ws.tool, "none");
  assert.equal(ws.packages.length, 0);
});

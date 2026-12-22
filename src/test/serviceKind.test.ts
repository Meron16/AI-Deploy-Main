import assert from "node:assert/strict";
import { test } from "node:test";
import { indexRepository } from "../analysis/repoIndex";
import { classifyService } from "../analysis/serviceKind";
import { makeProject } from "./helpers";

const kind = async (files: Record<string, string>): Promise<string> => {
  const root = await makeProject(files);
  return (await classifyService(root, await indexRepository(root))).kind;
};
const pkg = (o: object): string => JSON.stringify({ name: "x", ...o });

test("backend vs frontend vs fullstack classification with evidence", async () => {
  assert.equal(await kind({ "package.json": pkg({ dependencies: { "@nestjs/core": "10", typeorm: "0" } }), "src/main.ts": "app.listen(3000)" }), "backend");
  assert.equal(await kind({ "package.json": pkg({ dependencies: { express: "4" } }), "server.js": "app.get('/',()=>1); app.listen(3000)" }), "backend");
  assert.equal(await kind({ "package.json": pkg({ dependencies: { react: "18" }, devDependencies: { vite: "5" } }), "index.html": "<div id=root>", "src/App.tsx": "export const A=()=>null" }), "frontend");
  assert.equal(await kind({ "package.json": pkg({ dependencies: { vue: "3" } }), "src/App.vue": "<template/>" }), "frontend");
  assert.equal(await kind({ "package.json": pkg({ dependencies: { next: "14", react: "18" } }), "src/App.tsx": "" }), "fullstack");
  assert.equal(await kind({ "package.json": pkg({ dependencies: { express: "4", react: "18" } }), "src/App.tsx": "", "server.js": "app.listen(1)" }), "fullstack");
  assert.equal(await kind({ "package.json": pkg({ scripts: { start: "node a.js" } }) }), "backend");
  assert.equal(await kind({ "README.md": "x" }), "unknown");
});

test("an Express API that ships a tiny static page is still a backend", async () => {
  const root = await makeProject({ "package.json": pkg({ dependencies: { express: "4" } }), "public/index.html": "<h1>docs</h1>", "server.js": "app.get('/',()=>1);app.listen(3000)" });
  const c = await classifyService(root, await indexRepository(root));
  assert.equal(c.kind, "backend");
  assert.ok(c.evidence.length >= 2);
});

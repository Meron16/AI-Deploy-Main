import assert from "node:assert/strict";
import { test } from "node:test";
import { runRepair } from "../repair/repairEngine";
import { NodeExecutor } from "../core/exec";
import { sanitizedEnv, smokeRun } from "../repair/verifier";
import { makeProject, read } from "./helpers";

const pkg = (scripts: Record<string, string>): string => JSON.stringify({ name: "t", version: "1.0.0", scripts });

test("SMOKE: app that honours PORT is verified listening, then killed", async () => {
  const root = await makeProject({
    "package.json": pkg({ start: "node server.js" }),
    "server.js": "require('http').createServer((q,r)=>{r.end('ok')}).listen(process.env.PORT)"
  });
  const r = await smokeRun(root, "npm", { startupTimeoutMs: 8000 });
  assert.equal(r.status, "listening", r.detail + r.output);
  assert.equal(r.httpStatus, 200);
  // process was killed: the port is free again
  await assert.rejects(fetch(`http://127.0.0.1:${r.port}/`, { signal: AbortSignal.timeout(1000) }));
});

test("SMOKE: hard-coded port is detected as not-listening", async () => {
  const root = await makeProject({
    "package.json": pkg({ start: "node server.js" }),
    "server.js": "require('http').createServer((q,r)=>r.end('ok')).listen(39871)"
  });
  const r = await smokeRun(root, "npm", { startupTimeoutMs: 2500 });
  assert.equal(r.status, "not-listening", r.detail);
});

test("SMOKE: a database-config crash is inconclusive, not blamed on the code", async () => {
  const root = await makeProject({
    "package.json": pkg({ start: "node server.js" }),
    "server.js": "console.error('Error: Environment variable not found: DATABASE_URL'); process.exit(1)"
  });
  const r = await smokeRun(root, "npm", { startupTimeoutMs: 5000 });
  assert.equal(r.status, "crashed-env");
});

test("SMOKE: no start script → unrunnable; secrets are not inherited", async () => {
  const root = await makeProject({ "package.json": pkg({}) });
  assert.equal((await smokeRun(root, "npm")).status, "unrunnable");
  const env = sanitizedEnv(1234, {}, { PATH: "/bin", OPENAI_API_KEY: "sk-leak", DATABASE_URL: "postgres://x", GITHUB_TOKEN: "ghp_x" });
  assert.deepEqual(Object.keys(env).sort(), ["CI", "NODE_ENV", "PATH", "PORT"]);
  assert.equal(env.PORT, "1234");
});

test("SMOKE: engine verifies a port repair for real (runtimeSmoke on)", async () => {
  const root = await makeProject({
    "package.json": pkg({ start: "node server.js", build: "node -e 0" }),
    "server.js": "require('http').createServer((q,r)=>r.end('ok')).listen(3000)\n"
  });
  const logs: string[] = [];
  const report = await runRepair({
    root, executor: new NodeExecutor(), logger: (m) => logs.push(m), runtimeSmoke: true, maxAttempts: 2,
    seedOutput: "Error: listen EADDRINUSE: address already in use :::3000\nNo open ports detected, continuing to scan..."
  });
  const src = await read(root, "server.js");
  assert.match(src, /process\.env\.PORT/, `server.js should honour PORT: ${src}\n${report.summary}\n${logs.join("\n")}`);
  const after = await smokeRun(root, "npm", { startupTimeoutMs: 8000 });
  assert.equal(after.status, "listening");
});

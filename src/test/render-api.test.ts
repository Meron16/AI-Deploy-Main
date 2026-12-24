import assert from "node:assert/strict";
import * as http from "node:http";
import { AddressInfo } from "node:net";
import { test } from "node:test";
import { Redactor } from "../core/redact";
import { RenderApi, RenderApiError } from "../providers/render/api";
import { RenderProvider } from "../providers/render/renderProvider";
import { runProviderDeploy } from "../providers/run";
import { verifyHttp } from "../core/health";
import { ok, MockExecutor, makeProject } from "./helpers";

const KEY = "rnd_SUPERSECRETKEY123456789";
const SECRET_VALUE = "hunter2-very-secret-db-pass";

interface Mock {
  base: string;
  requests: Array<{ method: string; url: string; auth?: string; body: string }>;
  close(): Promise<void>;
  /** per-scenario overrides */
  mode: { auth?: boolean; rateLimitFirst?: number; buildFails?: boolean; hang?: boolean; existing?: boolean; deployPolls?: number };
}

async function startMock(mode: Mock["mode"] = {}): Promise<Mock> {
  const requests: Mock["requests"] = [];
  let rateLimited = 0;
  let polls = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const reqUrl = (req.url ?? "").replace(/^\/v1/, "");
      requests.push({ method: req.method ?? "", url: reqUrl, auth: req.headers.authorization, body });
      const send = (code: number, json: unknown, headers: Record<string, string> = {}): void => {
        res.writeHead(code, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(json));
      };
      if (mode.auth === false || req.headers.authorization !== `Bearer ${KEY}`) return send(401, { message: `invalid key echo ${KEY} and ${SECRET_VALUE}` });
      if (mode.rateLimitFirst && rateLimited < mode.rateLimitFirst) {
        rateLimited += 1;
        return send(429, { message: "slow down" }, { "retry-after": "0" });
      }
      const url = reqUrl;
      if (url.startsWith("/owners")) return send(200, [{ owner: { id: "own-1", name: "Team" } }]);
      if (req.method === "GET" && url.startsWith("/services?name=")) return send(200, mode.existing ? [{ service: { id: "srv-1", name: "demo-api", serviceDetails: { url: "https://demo-api.onrender.com" } } }] : []);
      if (req.method === "POST" && url === "/services") return send(201, { service: { id: "srv-1", name: "demo-api", serviceDetails: { url: "https://demo-api.onrender.com" } }, deployId: "dep-1" });
      if (req.method === "PUT" && url.startsWith("/services/srv-1/env-vars/")) return send(200, {});
      if (req.method === "POST" && url === "/services/srv-1/deploys") return send(201, { id: "dep-2", status: "created" });
      if (req.method === "GET" && /\/services\/srv-1\/deploys\/dep-\d/.test(url)) {
        if (mode.hang) return send(200, { id: "dep-1", status: "build_in_progress" });
        polls += 1;
        if (polls <= (mode.deployPolls ?? 1)) return send(200, { id: "dep-1", status: "build_in_progress" });
        return send(200, { id: "dep-1", status: mode.buildFails ? "build_failed" : "live" });
      }
      if (url.startsWith("/logs")) return send(200, { logs: [{ message: `npm ERR! boom with ${SECRET_VALUE}` }, { message: "error TS2304: Cannot find name 'x'" }] });
      if (req.method === "GET" && url === "/services/srv-1") return send(200, { id: "srv-1", name: "demo-api", serviceDetails: { url: "https://demo-api.onrender.com" } });
      send(404, { message: "not found" });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return { base, requests, mode, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const noSleep = async (): Promise<void> => undefined;

async function setup(mode: Mock["mode"], key = KEY, opts: { timeout?: number } = {}) {
  const mock = await startMock(mode);
  const redactor = new Redactor({ DB_PASSWORD: SECRET_VALUE });
  const logs: string[] = [];
  const root = await makeProject({ "package.json": JSON.stringify({ name: "demo-api", scripts: { start: "node a.js" } }) });
  const exec = new MockExecutor((argv) => {
    const k = argv.join(" ");
    if (k.includes("get-url")) return ok("https://github.com/acme/demo-api.git");
    if (k.includes("--abbrev-ref")) return ok("main");
    if (k.includes("--show-toplevel")) return ok(root);
    return ok("");
  });
  const api = new RenderApi({ apiKey: key, baseUrl: mock.base, redactor, sleep: noSleep });
  const provider = new RenderProvider({ api, exec, redactor, sleep: noSleep, pollIntervalMs: 0, deployTimeoutMs: opts.timeout ?? 5000 });
  const ctx = { root, logger: (m: string) => logs.push(m), env: { DB_PASSWORD: SECRET_VALUE, NODE_ENV: "production", FOO: "bar-value" } };
  return { mock, provider, ctx, logs, exec };
}

test("RENDER API: create → env vars in body only → deploy → live → URL; no secret in logs or argv", async () => {
  const { mock, provider, ctx, logs, exec } = await setup({});
  try {
    const result = await runProviderDeploy(provider, ctx);
    assert.equal(result.success, true, result.output);
    assert.match(result.output, /https:\/\/demo-api\.onrender\.com/);
    const create = mock.requests.find((r) => r.method === "POST" && r.url === "/services");
    assert.ok(create, "service created");
    const body = JSON.parse(create.body);
    assert.deepEqual(body.envVars.map((e: { key: string }) => e.key).sort(), ["DB_PASSWORD", "FOO"]); // NODE_ENV/PORT never synced
    assert.equal(body.serviceDetails.plan, "free");
    assert.equal(body.autoDeploy, "no");
    assert.ok(mock.requests.every((r) => r.auth === `Bearer ${KEY}`));
    // no env value or key on any command line, log line or URL
    const everything = JSON.stringify(exec.calls) + logs.join("\n") + result.output + mock.requests.map((r) => r.url).join("\n");
    assert.ok(!everything.includes(SECRET_VALUE) && !everything.includes(KEY));
  } finally { await mock.close(); }
});

test("RENDER API: existing service → env vars PUT one by one, new deploy triggered", async () => {
  const { mock, provider, ctx } = await setup({ existing: true });
  try {
    const result = await runProviderDeploy(provider, ctx);
    assert.equal(result.success, true, result.output);
    assert.ok(mock.requests.some((r) => r.method === "PUT" && r.url === "/services/srv-1/env-vars/DB_PASSWORD"));
    assert.ok(mock.requests.some((r) => r.method === "POST" && r.url === "/services/srv-1/deploys"));
    assert.ok(!mock.requests.some((r) => r.method === "POST" && r.url === "/services"));
    assert.ok(!mock.requests.some((r) => r.url.includes(SECRET_VALUE)), "values never in URLs");
  } finally { await mock.close(); }
});

test("RENDER API: 401 is a clear auth error and never echoes the key or env values", async () => {
  const { mock, provider, ctx } = await setup({}, "rnd_WRONGKEYWRONGKEY12345");
  try {
    const auth = await provider.verifyAuth();
    assert.equal(auth.ok, false);
    assert.match(auth.detail, /API key was rejected/);
    const result = await runProviderDeploy(provider, ctx);
    assert.equal(result.success, false);
    assert.ok(!result.output.includes(SECRET_VALUE) && !result.output.includes("WRONGKEY"));
  } finally { await mock.close(); }
});

test("RENDER API: the server's error body echoing secrets is redacted", async () => {
  const mock = await startMock({});
  try {
    const api = new RenderApi({ apiKey: KEY, baseUrl: mock.base, redactor: new Redactor({ DB_PASSWORD: SECRET_VALUE }), sleep: noSleep });
    await assert.rejects(api.request("GET", "/nope"), (e: unknown) => !(e as Error).message.includes(SECRET_VALUE));
    const bad = new RenderApi({ apiKey: "rnd_BADBADBADBADBAD123456", baseUrl: mock.base, redactor: new Redactor({ DB_PASSWORD: SECRET_VALUE }), sleep: noSleep });
    await assert.rejects(bad.request("GET", "/owners"), (e: unknown) => e instanceof RenderApiError && e.kind === "auth" && !e.message.includes(SECRET_VALUE) && !e.message.includes(KEY));
  } finally { await mock.close(); }
});

test("RENDER API: 429 is retried with Retry-After then succeeds; exhausted retries surface rate-limit", async () => {
  const mock = await startMock({ rateLimitFirst: 2 });
  try {
    const api = new RenderApi({ apiKey: KEY, baseUrl: mock.base, sleep: noSleep });
    assert.equal((await api.firstOwner()).id, "own-1");
    assert.equal(mock.requests.length, 3);
  } finally { await mock.close(); }
  const always = await startMock({ rateLimitFirst: 99 });
  try {
    const api = new RenderApi({ apiKey: KEY, baseUrl: always.base, sleep: noSleep, maxRetries: 2 });
    await assert.rejects(api.firstOwner(), (e: unknown) => e instanceof RenderApiError && e.kind === "rate-limit");
  } finally { await always.close(); }
});

test("RENDER API: build failure → failed result carries redacted build logs (so the repair engine can classify them)", async () => {
  const { mock, provider, ctx } = await setup({ buildFails: true });
  try {
    const result = await runProviderDeploy(provider, ctx);
    assert.equal(result.success, false);
    assert.match(result.output, /TS2304/);
    assert.ok(!result.output.includes(SECRET_VALUE));
  } finally { await mock.close(); }
});

test("RENDER API: a deploy that never finishes times out as a failure instead of hanging", async () => {
  const { mock, provider, ctx } = await setup({ hang: true }, KEY, { timeout: 50 });
  try {
    const result = await runProviderDeploy(provider, ctx);
    assert.equal(result.success, false);
    assert.match(result.output, /Timed out/);
  } finally { await mock.close(); }
});

test("RENDER API: request timeout is reported as a timeout error", async () => {
  const server = http.createServer(() => undefined); // never answers
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const api = new RenderApi({ apiKey: KEY, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requestTimeoutMs: 80, maxRetries: 0, sleep: noSleep });
    await assert.rejects(api.firstOwner(), (e: unknown) => e instanceof RenderApiError && e.kind === "timeout");
  } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
});

test("RENDER API: verifyHttp probes the URL the provider returned (local stand-in)", async () => {
  const app = http.createServer((_q, r) => { r.writeHead(200); r.end("ok"); });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  try {
    const h = await verifyHttp(`http://127.0.0.1:${(app.address() as AddressInfo).port}/`, { attempts: 1 });
    assert.equal(h.healthy, true);
  } finally { await new Promise((r) => app.close(r)); }
});

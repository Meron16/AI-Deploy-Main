import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeEnvironment, guessApiUrlVariable, selectBackendEnv, selectFrontendEnv } from "../core/envPolicy";
import { CATALOG } from "../providers/catalog";
import { recommendProvider } from "../providers/recommend";
import { ProjectRequirements } from "../providers/types";

test("static frontends receive ONLY client-prefixed variables; backend secrets are withheld", () => {
  const sel = selectFrontendEnv({ VITE_API_URL: "https://api.x", DATABASE_URL: "postgres://u:p@h/d", JWT_SECRET: "s3cret", PORT: "3000", VITE_SECRET_KEY: "oops" }, false);
  assert.deepEqual(Object.keys(sel.send), ["VITE_API_URL"]);
  assert.ok(sel.withheld.some((w) => w.key === "DATABASE_URL"));
  assert.ok(sel.withheld.some((w) => w.key === "VITE_SECRET_KEY" && /public/.test(w.reason)));
  assert.ok(!JSON.stringify(sel.withheld).includes("s3cret"), "withheld list never carries values");
});

test("backend env excludes platform-managed variables and invalid keys", () => {
  assert.deepEqual(selectBackendEnv({ DATABASE_URL: "x", PORT: "1", NODE_ENV: "p", "BAD KEY": "v", RENDER_X: "1", EMPTY: " " }), { DATABASE_URL: "x" });
});

test("API URL variable is only guessed when unambiguous", () => {
  assert.equal(guessApiUrlVariable(["VITE_API_URL", "VITE_TITLE"]), "VITE_API_URL");
  assert.equal(guessApiUrlVariable(["VITE_API_URL", "VITE_BACKEND_URL"]), undefined);
  assert.equal(guessApiUrlVariable(["API_URL"]), undefined);
});

test("environment analysis flags missing, exposed and committed secrets without revealing values", () => {
  const f = analyzeEnvironment({ usedByBackend: ["DATABASE_URL", "JWT_SECRET", "PORT"], usedByFrontend: ["VITE_JWT_SECRET", "DATABASE_URL"], definedBackend: ["JWT_SECRET"], definedFrontend: [], envFileTracked: true, envIgnored: false });
  const text = f.map((x) => `${x.level}:${x.message}`).join("\n");
  assert.match(text, /DATABASE_URL/);
  assert.match(text, /error:VITE_JWT_SECRET/);
  assert.match(text, /tracked by git/);
  assert.ok(!/PORT/.test(text), "PORT is provided by the host");
});

const base: ProjectRequirements = { kind: "backend", framework: "nestjs", needsWebsockets: false, needsPersistentDisk: false, needsBackgroundWorker: false, needsDatabase: true, hasGitRemote: true, existing: [], allowCardRequired: false, allowLocalTunnel: false };

test("backend: free host chosen; card-required hosts and the local tunnel are rejected, not ranked", () => {
  const r = recommendProvider(base);
  assert.equal(r.chosen, "render");
  assert.ok(r.rejected.find((x) => x.id === "railway" && /payment/.test(x.reason)));
  assert.ok(r.rejected.find((x) => x.id === "tunnel"));
  assert.ok(!r.ranked.some((x) => x.id === "tunnel" || x.id === "vercel"));
});

test("no git remote makes Render ineligible instead of failing later", () => {
  const r = recommendProvider({ ...base, hasGitRemote: false });
  assert.equal(r.chosen, undefined);
  assert.match(r.rejected.find((x) => x.id === "render")?.reason ?? "", /git remote/);
});

test("persistent disk / workers exclude incompatible providers; authorizing cards opens Fly/Railway", () => {
  assert.equal(recommendProvider({ ...base, needsPersistentDisk: true }).chosen, undefined);
  const r = recommendProvider({ ...base, needsPersistentDisk: true, needsBackgroundWorker: true, allowCardRequired: true });
  assert.ok(["railway", "fly"].includes(r.chosen as string));
  assert.ok(!r.ranked.some((x) => x.id === "render"));
});

test("existing deployment target is preferred; an explicit incompatible preference is NOT silently overridden", () => {
  assert.equal(recommendProvider({ ...base, allowCardRequired: true, existing: ["railway"] }).chosen, "railway");
  const r = recommendProvider({ ...base, needsWebsockets: true }, "vercel");
  assert.equal(r.chosen, undefined);
  assert.ok(r.rejected.some((x) => x.id === "vercel"));
});

test("frontends: Vercel for SPA/Next; WebSockets are not a frontend concern", () => {
  assert.equal(recommendProvider({ ...base, kind: "frontend", framework: "vite+react", hasGitRemote: false }).chosen, "vercel");
  assert.equal(recommendProvider({ ...base, kind: "frontend", framework: "next.js" }).chosen, "vercel");
});

test("no provider is claimed 'verified' without real-account evidence", () => {
  for (const p of Object.values(CATALOG)) {
    assert.ok(p.status !== "verified" || p.verifiedOn, `${p.id} claims verified without a date`);
    assert.notEqual(p.status, "verified", "nothing has been exercised against a real account yet");
  }
});

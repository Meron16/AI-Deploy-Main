import "./vscodeStub";
import assert from "node:assert/strict";
import { test } from "node:test";
import { LegacyCliProvider } from "../providers/legacyProviders";
import { runProviderDeploy } from "../providers/run";

test("DeployProvider: legacy wrapper delegates to the unchanged deployer and exposes status/url", async () => {
  const calls: string[] = [];
  const p = new LegacyCliProvider("vercel", async (root) => { calls.push(root); return { success: true, output: "Production: https://web-x.vercel.app" }; });
  const result = await runProviderDeploy(p, { root: "/r", logger: () => undefined, env: {} });
  assert.deepEqual(calls, ["/r"]);
  assert.equal(result.success, true);
  assert.match(result.output, /https:\/\/web-x\.vercel\.app/);
  const failing = new LegacyCliProvider("fly", async () => ({ success: false, output: "boom" }));
  const bad = await runProviderDeploy(failing, { root: "/r", logger: () => undefined, env: {} });
  assert.deepEqual(bad, { success: false, output: "boom" });
});

test("DeployProvider: exports are wired in the executor for all three CLI providers", () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { legacyProvider } = require("../services/deploymentExecutor") as typeof import("../services/deploymentExecutor");
  for (const id of ["vercel", "fly", "railway"] as const) assert.equal(legacyProvider(id).id, id);
});

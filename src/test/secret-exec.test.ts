import assert from "node:assert/strict";
import { test } from "node:test";
import { runHiddenSecretCommand } from "../core/secretExec";

test("secret values passed as arguments never reach the logger or the result", async () => {
  const secret = "s3cr3t-Value-0123456789";
  const logged: string[] = [];
  const result = await runHiddenSecretCommand(
    process.cwd(),
    [process.execPath, "-e", "console.log('got', process.argv[1]); console.error('err', process.argv[1])", `JWT_SECRET=${secret}`],
    [secret],
    (line) => logged.push(line),
    { label: "tool set JWT_SECRET=***" }
  );
  assert.equal(result.success, true);
  assert.ok(!result.output.includes(secret), result.output);
  assert.ok(!logged.join("\n").includes(secret), logged.join("\n"));
  assert.ok(result.output.includes("[REDACTED]"));
  assert.ok(logged[0].includes("JWT_SECRET=***"));
});

test("a failing command reports failure with redacted output", async () => {
  const secret = "another-secret-value-42";
  const result = await runHiddenSecretCommand(
    process.cwd(),
    [process.execPath, "-e", `console.error(${JSON.stringify(secret)}); process.exit(3)`],
    [secret],
    () => undefined
  );
  assert.equal(result.success, false);
  assert.ok(!result.output.includes(secret));
});

test("a missing executable fails cleanly", async () => {
  const result = await runHiddenSecretCommand(process.cwd(), ["definitely-not-a-real-binary-xyz"], [], () => undefined);
  assert.equal(result.success, false);
});

import { Redactor } from "../core/redact";

test("redactor hides account emails and OS user names in paths", () => {
  const r = new Redactor();
  const out = r.redact("Logged in as jane.doe@example.com at C:\\Users\\Jane\\proj and /home/jane/app");
  assert.ok(!out.includes("jane.doe@example.com"));
  assert.ok(!/Jane\\proj/.test(out));
  assert.ok(!out.includes("/home/jane"));
});

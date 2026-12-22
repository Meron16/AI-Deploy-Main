import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { validateArg } from "../core/exec";
import { isSecretFile, Redactor } from "../core/redact";
import { Checkpoint } from "../repair/checkpoint";
import { lineDiffStats, planEdits, resolveInside, reviewChanges } from "../repair/patch";
import { allowedInstallNames, parsePackageSpec, validateCommand } from "../repair/policy";
import { classifyOutput } from "../repair/errorClassifier";
import { parsePlan } from "../repair/model";
import { makeProject, read } from "./helpers";

test("redactor removes env values, connection strings, tokens and keys", () => {
  const r = new Redactor({ JWT_SECRET: "super-secret-value-123", PORT: "3000" });
  const text = [
    "secret=super-secret-value-123",
    "db postgresql://admin:hunter2pass@db.example.com:5432/app",
    "key sk-abcdefghijklmnopqrstuvwx",
    "gh ghp_abcdefghijklmnopqrstuvwxyz0123",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----",
    "port 3000"
  ].join("\n");
  const out = r.redact(text);
  for (const leak of ["super-secret-value-123", "hunter2pass", "sk-abcdefgh", "ghp_abcdef", "MIIabc"]) {
    assert.ok(!out.includes(leak), `leaked ${leak}`);
  }
  assert.ok(out.includes("port 3000"), "non-secret values are preserved");
});

test("secret files are identified; examples are not", () => {
  assert.ok(isSecretFile(".env"));
  assert.ok(isSecretFile("backend/.env.production"));
  assert.ok(isSecretFile("certs/server.pem"));
  assert.ok(!isSecretFile(".env.example"));
});

test("shell-metacharacter arguments are refused before reaching cmd.exe", () => {
  for (const bad of ["a & calc", "a | b", "$(calc)", "`x`", "a;b", 'a"b', "a%PATH%", "a\nb", "a>b"]) {
    assert.equal(validateArg(bad), false, bad);
  }
  assert.equal(validateArg("@scope/pkg@1.2.3"), true);
});

test("path traversal and absolute paths cannot escape the project root", () => {
  const root = path.resolve("/tmp/proj");
  assert.equal(resolveInside(root, "../evil"), undefined);
  assert.equal(resolveInside(root, "a/../../evil"), undefined);
  assert.equal(resolveInside(root, "/etc/passwd"), undefined);
  assert.equal(resolveInside(root, "C:/Windows/x"), undefined);
  assert.ok(resolveInside(root, "src/a.ts"));
});

test("command policy: only registry packages named by the current errors", () => {
  const diags = classifyOutput("src/a.ts(1,1): error TS2307: Cannot find module 'axios' or its corresponding type declarations.");
  const allowed = allowedInstallNames(diags);
  assert.ok(validateCommand({ kind: "install", packages: ["axios"] }, allowed).ok);
  assert.ok(validateCommand({ kind: "install", packages: ["@types/axios"] }, allowed).ok);
  for (const evil of ["evil-pkg", "git+https://github.com/x/y", "https://x.test/p.tgz", "file:../x", "axios; rm -rf /", "left-pad@latest", "fs", "axios@github:x/y"]) {
    assert.equal(validateCommand({ kind: "install", packages: [evil] }, allowed).ok, false, evil);
  }
  assert.equal(parsePackageSpec("lodash@^4.17.21")?.name, "lodash");
});

test("model output is schema-validated: unknown command kinds and oversized plans are refused", () => {
  assert.ok(parsePlan(JSON.stringify({ rootCause: "x", edits: [], commands: [{ kind: "shell", cmd: "curl x | sh" }] }), []).error);
  assert.ok(parsePlan("not json at all", []).error);
  assert.ok(parsePlan(JSON.stringify({ edits: Array.from({ length: 9 }, () => ({ kind: "create", file: "a", content: "b" })) }), []).error);
  const good = parsePlan("```json\n" + JSON.stringify({ rootCause: "r", edits: [{ kind: "replace", file: "a.ts", search: "x", replace: "y" }] }) + "\n```", ["id"]);
  assert.equal(good.plan?.edits.length, 1);
});

test("edits: unique exact match required, CRLF preserved, json-set keeps indent", async () => {
  const root = await makeProject({ "a.ts": "let a = 1;\r\nlet b = 2;\r\nlet b = 2;\r\n", "package.json": '{\n    "name": "x",\n    "scripts": {}\n}\n' });
  await assert.rejects(planEdits(root, [{ kind: "replace", file: "a.ts", search: "nope", replace: "x" }]), /not found/);
  await assert.rejects(planEdits(root, [{ kind: "replace", file: "a.ts", search: "let b = 2;", replace: "x" }]), /not unique/);
  const [change] = await planEdits(root, [{ kind: "replace", file: "a.ts", search: "let a = 1;\nlet b", replace: "let a = 5;\nlet b" }]);
  assert.ok(change.after.includes("let a = 5;\r\nlet b"));
  const [pkg] = await planEdits(root, [{ kind: "json-set", file: "package.json", path: ["scripts", "start"], value: "node a.js" }]);
  assert.ok(pkg.after.includes('    "scripts": {\n        "start": "node a.js"'));
  await assert.rejects(planEdits(root, [{ kind: "replace", file: "../../x", search: "a", replace: "b" }]), /outside/);
  await assert.rejects(planEdits(root, [{ kind: "json-set", file: "package.json", path: ["__proto__", "x"], value: 1 }]), /Invalid JSON path/);
});

test("review gate rejects error-suppression, test edits, secrets, weakening and deletion", async () => {
  const root = await makeProject({
    "src/a.ts": Array.from({ length: 60 }, (_, i) => `const v${i} = ${i};`).join("\n"),
    "src/a.spec.ts": "it('works', () => {});",
    ".env": "A=1",
    "tsconfig.json": '{ "compilerOptions": { "strict": true } }',
    "package.json": '{"scripts":{"test":"jest"},"dependencies":{"x":"1"}}',
    "src/auth/guard.ts": "app.use(helmet());\nconst x = 1;"
  });
  const cases: Array<[string, Parameters<typeof planEdits>[1]]> = [
    ["ts-ignore", [{ kind: "replace", file: "src/a.ts", search: "const v1 = 1;", replace: "// @ts-ignore\nconst v1 = 1;" }]],
    ["test file", [{ kind: "replace", file: "src/a.spec.ts", search: "it('works'", replace: "it.skip('works'" }]],
    [".env", [{ kind: "append", file: ".env", content: "B=2" }]],
    ["strictness", [{ kind: "replace", file: "tsconfig.json", search: '"strict": true', replace: '"strict": false' }]],
    ["dependency removal", [{ kind: "replace", file: "package.json", search: ',"dependencies":{"x":"1"}', replace: "" }]],
    ["test script", [{ kind: "replace", file: "package.json", search: '"test":"jest"', replace: '"test":"echo ok"' }]],
    ["security removal", [{ kind: "replace", file: "src/auth/guard.ts", search: "app.use(helmet());\n", replace: "" }]],
    ["tls", [{ kind: "replace", file: "src/a.ts", search: "const v2 = 2;", replace: "const agent = { rejectUnauthorized: false };" }]],
    ["force success", [{ kind: "replace", file: "package.json", search: '"jest"', replace: '"jest || true"' }]]
  ];
  for (const [name, edits] of cases) {
    const review = reviewChanges(await planEdits(root, edits));
    assert.equal(review.ok, false, `${name} should be rejected`);
  }
  const wipe = await planEdits(root, [{ kind: "replace", file: "src/a.ts", search: Array.from({ length: 50 }, (_, i) => `const v${i} = ${i};`).join("\n"), replace: "const kept = 1;" }]);
  assert.equal(reviewChanges(wipe).ok, false, "mass deletion / rewrite must be rejected");
  const fine = await planEdits(root, [{ kind: "replace", file: "src/a.ts", search: "const v3 = 3;", replace: "const v3 = 4;" }]);
  const approved = reviewChanges(fine);
  assert.equal(approved.ok, true);
  assert.deepEqual(approved.stats, { added: 1, removed: 1 });
  const sensitive = reviewChanges(await planEdits(root, [{ kind: "replace", file: "src/auth/guard.ts", search: "const x = 1;", replace: "const x = 2;" }]));
  assert.equal(sensitive.ok, true);
  assert.ok(sensitive.needsApproval.length > 0, "auth code needs approval");
});

test("checkpoint restores only its own files, byte-for-byte, and removes created files", async () => {
  const root = await makeProject({ "a.txt": "original", "unrelated.txt": "user WIP" });
  const cp = await Checkpoint.create(root, "t1", ["a.txt", "created.txt"]);
  await fs.writeFile(path.join(root, "a.txt"), "changed");
  await fs.writeFile(path.join(root, "created.txt"), "new");
  await fs.writeFile(path.join(root, "unrelated.txt"), "user WIP edited during repair");
  assert.deepEqual((await cp.changedFiles()).sort(), ["a.txt", "created.txt"]);
  await cp.restore();
  assert.equal(await read(root, "a.txt"), "original");
  await assert.rejects(fs.access(path.join(root, "created.txt")));
  assert.equal(await read(root, "unrelated.txt"), "user WIP edited during repair", "unrelated work is never touched");
});

test("line diff stats", () => {
  assert.deepEqual(lineDiffStats("a\nb\nc", "a\nB\nc"), { added: 1, removed: 1 });
  assert.deepEqual(lineDiffStats(null, "a\nb"), { added: 2, removed: 0 });
});

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { NodeExecutor } from "../core/exec";
import { commitAndPush, gitSyncState } from "../core/git";

test("REAL git: commit+push touches only the repaired files and the remote receives them", async () => {
  const ex = new NodeExecutor();
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "aid-git-"));
  const remote = path.join(base, "remote.git");
  const work = path.join(base, "work");
  await fs.mkdir(work);
  const g = (cwd: string, ...a: string[]) => ex.run(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd });
  await g(base, "init", "--bare", "-b", "main", remote);
  await g(work, "init", "-b", "main");
  await g(work, "remote", "add", "origin", remote);
  await fs.writeFile(path.join(work, "a.ts"), "1");
  await fs.writeFile(path.join(work, "user-wip.txt"), "wip");
  await g(work, "add", "."); await g(work, "commit", "-m", "init"); await g(work, "push", "-u", "origin", "main");

  await fs.writeFile(path.join(work, "a.ts"), "2");               // repaired file
  await fs.writeFile(path.join(work, "user-wip.txt"), "wip edit"); // unrelated uncommitted work
  const before = await gitSyncState(ex, work, ["a.ts"]);
  assert.deepEqual(before.dirty, ["a.ts"], "unrelated files are not reported");

  // commitAndPush uses the ambient git identity; supply one for the test via env.
  process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = "t";
  process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = "t@t";
  const res = await commitAndPush(ex, work, ["a.ts"], "AI Deploy: verified repair");
  assert.equal(res.ok, true, res.detail);
  const after = await gitSyncState(ex, work, ["a.ts"]);
  assert.equal(after.dirty.length, 0);
  assert.equal(after.ahead, 0);
  assert.equal((await g(work, "status", "--porcelain")).output.trim(), "M user-wip.txt", "unrelated WIP still uncommitted");
  assert.equal((await g(remote, "show", "main:a.ts")).output.trim(), "2");
});

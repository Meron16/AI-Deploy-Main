import { CommandExecutor } from "./exec";

export interface GitSyncState {
  isRepo: boolean;
  branch?: string;
  /** Repo-relative paths with uncommitted changes among the files we care about. */
  dirty: string[];
  /** Commits not yet on the upstream branch. */
  ahead: number;
  hasUpstream: boolean;
}

const SAFE_BRANCH = /^[A-Za-z0-9._/-]{1,100}$/;

async function git(exec: CommandExecutor, cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  const r = await exec.run(["git", ...args], { cwd, timeoutMs: 120_000 });
  return { ok: r.success, out: r.output.trim() };
}

export async function gitSyncState(exec: CommandExecutor, root: string, files: string[]): Promise<GitSyncState> {
  const top = await git(exec, root, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) return { isRepo: false, dirty: [], ahead: 0, hasUpstream: false };
  const branch = (await git(exec, root, ["rev-parse", "--abbrev-ref", "HEAD"])).out;
  const status = await git(exec, root, ["status", "--porcelain", "--", ...(files.length ? files : ["."])]);
  const dirty = status.out.split(/\r?\n/).filter(Boolean).map((l) => /^\s*(?:[MADRCU?!]{1,2})\s+(.*)$/.exec(l)?.[1]?.replace(/^"|"$/g, "") ?? "").filter(Boolean);
  const ahead = await git(exec, root, ["rev-list", "--count", "@{u}..HEAD"]);
  return { isRepo: true, branch, dirty, ahead: ahead.ok ? Number(ahead.out) || 0 : 0, hasUpstream: ahead.ok };
}

/**
 * Commit ONLY the given files and push the current branch. Never `git add -A`: unrelated
 * work stays untouched. Fails closed on any unexpected branch name.
 */
export async function commitAndPush(exec: CommandExecutor, root: string, files: string[], message: string): Promise<{ ok: boolean; detail: string }> {
  if (files.length === 0) return { ok: true, detail: "nothing to commit" };
  const branch = (await git(exec, root, ["rev-parse", "--abbrev-ref", "HEAD"])).out;
  if (!SAFE_BRANCH.test(branch) || branch === "HEAD") return { ok: false, detail: "Not on a named branch; refusing to push." };
  const add = await git(exec, root, ["add", "--", ...files]);
  if (!add.ok) return { ok: false, detail: add.out };
  const commit = await git(exec, root, ["commit", "-m", message, "--only", "--", ...files]);
  if (!commit.ok && !/nothing to commit/i.test(commit.out)) return { ok: false, detail: commit.out };
  const push = await git(exec, root, ["push", "origin", branch]);
  return { ok: push.ok, detail: push.ok ? `pushed ${branch}` : push.out };
}

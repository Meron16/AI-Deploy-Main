import * as fs from "node:fs/promises";
import * as path from "node:path";

/**
 * File-level checkpoints. We snapshot ONLY the files a repair may touch, byte-for-byte,
 * and restore ONLY those. That keeps unrelated uncommitted work untouched regardless of
 * the state of the git working tree (unlike `git stash` / `git checkout .`).
 */
export class Checkpoint {
  private constructor(
    readonly id: string,
    readonly root: string,
    private readonly snapshot: Map<string, Buffer | null>
  ) {}

  static async create(root: string, id: string, relFiles: string[]): Promise<Checkpoint> {
    const snapshot = new Map<string, Buffer | null>();
    for (const rel of new Set(relFiles.map(normalizeRel))) {
      const abs = path.join(root, rel);
      try {
        snapshot.set(rel, await fs.readFile(abs));
      } catch {
        snapshot.set(rel, null);
      }
    }
    const checkpoint = new Checkpoint(id, root, snapshot);
    await checkpoint.persist();
    return checkpoint;
  }

  get files(): string[] {
    return [...this.snapshot.keys()];
  }

  /** Restore every snapshotted file; files that did not exist before are removed. */
  async restore(): Promise<string[]> {
    const restored: string[] = [];
    for (const [rel, content] of this.snapshot) {
      const abs = path.join(this.root, rel);
      let current: Buffer | null = null;
      try {
        current = await fs.readFile(abs);
      } catch {
        current = null;
      }
      if (content === null) {
        if (current !== null) {
          await fs.rm(abs, { force: true });
          restored.push(rel);
        }
      } else if (current === null || !current.equals(content)) {
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, content);
        restored.push(rel);
      }
    }
    return restored;
  }

  /** Files whose current content differs from the snapshot. */
  async changedFiles(): Promise<string[]> {
    const changed: string[] = [];
    for (const [rel, content] of this.snapshot) {
      let current: Buffer | null = null;
      try {
        current = await fs.readFile(path.join(this.root, rel));
      } catch {
        current = null;
      }
      if ((content === null) !== (current === null) || (content && current && !content.equals(current))) {
        changed.push(rel);
      }
    }
    return changed;
  }

  private async prune(dir: string, keep: number): Promise<void> {
    const names = (await fs.readdir(dir)).sort();
    for (const old of names.slice(0, Math.max(0, names.length - keep))) {
      await fs.rm(path.join(dir, old), { recursive: true, force: true });
    }
  }

  /** Best-effort on-disk copy so a crashed session can still be recovered by hand. */
  private async persist(): Promise<void> {
    try {
      const dir = path.join(this.root, ".ai-deploy", "checkpoints", this.id);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(this.root, ".ai-deploy", ".gitignore"), "*\n", "utf8");
      const manifest: Record<string, boolean> = {};
      for (const [rel, content] of this.snapshot) {
        manifest[rel] = content !== null;
        if (content !== null) {
          const target = path.join(dir, "files", rel);
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.writeFile(target, content);
        }
      }
      await fs.writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
      await this.prune(path.join(this.root, ".ai-deploy", "checkpoints"), 20);
    } catch {
      // In-memory snapshot is authoritative; disk copy is a convenience.
    }
  }
}

export function normalizeRel(rel: string): string {
  return rel.replace(/\\/g, "/").replace(/^\.\//, "");
}

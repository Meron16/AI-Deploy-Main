import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CommandExecutor, ExecOptions, ExecResult } from "../core/exec";
import { ModelRequest, ModelResponse, RepairModel, RepairPlan } from "../repair/types";

export async function makeProject(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aid-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
  }
  await fs.mkdir(path.join(root, "node_modules"), { recursive: true });
  return root;
}

export async function read(root: string, rel: string): Promise<string> {
  return fs.readFile(path.join(root, rel), "utf8");
}

export type Handler = (argv: string[], options: ExecOptions) => ExecResult | Promise<ExecResult>;

/** Executor double for tests. NEVER used to claim a real deployment happened. */
export class MockExecutor implements CommandExecutor {
  readonly calls: string[][] = [];
  constructor(private readonly handler: Handler) {}
  async run(argv: string[], options: ExecOptions): Promise<ExecResult> {
    this.calls.push(argv);
    return this.handler(argv, options);
  }
}

export const ok = (output = ""): ExecResult => ({ success: true, exitCode: 0, output, timedOut: false });
export const fail = (output: string): ExecResult => ({ success: false, exitCode: 1, output, timedOut: false });

/** Scripted stand-in for an LLM so the engine's safety gates can be tested deterministically. */
export class ScriptedModel implements RepairModel {
  readonly name = "scripted-test-model";
  readonly requests: ModelRequest[] = [];
  constructor(private readonly responses: Array<Partial<RepairPlan> | { error: string }>) {}
  async propose(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const next = this.responses[Math.min(this.requests.length - 1, this.responses.length - 1)];
    if ("error" in next) {
      return { error: next.error };
    }
    return {
      plan: {
        source: "llm",
        title: "scripted",
        diagnosisIds: [],
        rootCause: "scripted root cause",
        explanation: "scripted",
        edits: [],
        commands: [],
        ...next
      }
    };
  }
}

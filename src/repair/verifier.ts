import * as path from "node:path";
import { CommandExecutor, ExecResult, stripAnsi } from "../core/exec";
import { classifyOutput } from "./errorClassifier";
import { exists, readPackageJson } from "./projectFacts";
import { Diagnostic, ProjectFacts } from "./types";

export interface VerifyStep {
  name: string;
  argv: string[];
}

export interface VerifyResult {
  ok: boolean;
  /** False when the project exposes nothing we can run to verify (no build script, no tsconfig). */
  verifiable: boolean;
  output: string;
  diags: Diagnostic[];
  failedStep?: string;
}

export function runScriptArgv(pm: ProjectFacts["packageManager"], script: string): string[] {
  return pm === "yarn" ? ["yarn", script] : [pm, "run", script];
}

export async function buildVerifySteps(root: string, facts: ProjectFacts): Promise<VerifyStep[]> {
  const pkg = await readPackageJson(root);
  const steps: VerifyStep[] = [];
  if (pkg?.scripts?.build) {
    steps.push({ name: "build", argv: runScriptArgv(facts.packageManager, "build") });
  } else if ((await exists(path.join(root, "tsconfig.json"))) && facts.dependencies.includes("typescript")) {
    steps.push({ name: "typecheck", argv: ["npx", "--no-install", "tsc", "--noEmit"] });
  }
  return steps;
}

export function hasRealTestScript(scripts: Record<string, string>): boolean {
  const t = scripts.test;
  return Boolean(t) && !/no test specified/i.test(t);
}

export async function runVerification(
  root: string,
  steps: VerifyStep[],
  executor: CommandExecutor,
  onOutput?: (chunk: string) => void,
  timeoutMs = 10 * 60 * 1000
): Promise<VerifyResult> {
  if (steps.length === 0) {
    return { ok: false, verifiable: false, output: "No build script or TypeScript config found to verify with.", diags: [] };
  }
  let combined = "";
  for (const step of steps) {
    const result: ExecResult = await executor.run(step.argv, { cwd: root, timeoutMs, onOutput });
    combined += `\n${result.output}`;
    if (!result.success) {
      return { ok: false, verifiable: true, output: combined.trim(), diags: classifyOutput(combined), failedStep: step.name };
    }
  }
  return { ok: true, verifiable: true, output: combined.trim(), diags: [] };
}

/* ---------------- Runtime smoke verification ---------------- */

export interface SmokeResult {
  /**
   * listening: bound the injected PORT and answered HTTP.
   * not-listening: stayed up (or exited) without ever answering on PORT — the port/start repair did NOT work.
   * crashed-env: exited with an error that points at missing external config (DB, secrets) — inconclusive, not a code fault.
   * unrunnable: nothing to start (no start script / entry file).
   */
  status: "listening" | "not-listening" | "crashed-env" | "unrunnable";
  port?: number;
  httpStatus?: number;
  detail: string;
  output: string;
}

/** Only these variables reach the app under test. No secrets, no inherited tokens. */
export function sanitizedEnv(port: number, extra: Record<string, string> = {}, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const keep = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "ComSpec", "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PATHEXT"];
  const env: Record<string, string> = {};
  for (const k of keep) {
    const v = base[k];
    if (v !== undefined) env[k] = v;
  }
  return { ...env, NODE_ENV: "production", PORT: String(port), CI: "1", ...extra };
}

export async function findFreePort(): Promise<number> {
  const net = await import("node:net");
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as import("node:net").AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

const ENV_CRASH = /(ECONNREFUSED|ENOTFOUND|getaddrinfo|database|DATABASE_URL|PrismaClient|Can't reach database|password authentication|missing (required )?env|is not defined in the environment|Environment variable not found|Invalid environment|JWT_SECRET|secret.*(required|missing)|must be provided)/i;

/** Decide what to run: the project's own start script wins (that is what the host will run). */
export async function resolveStartArgv(root: string, pm: ProjectFacts["packageManager"]): Promise<string[] | undefined> {
  const pkg = await readPackageJson(root);
  const scripts = pkg?.scripts ?? {};
  const script = scripts["start:prod"] ? "start:prod" : scripts.start ? "start" : undefined;
  if (script) {
    const body = scripts[script];
    const m = body.match(/^node\s+([A-Za-z0-9_./-]+)$/);
    if (m) return ["node", m[1]]; // run directly: avoids npm wrapper killing issues
    return runScriptArgv(pm, script);
  }
  if (pkg?.main && (await exists(path.join(root, pkg.main)))) return ["node", pkg.main];
  return undefined;
}

export async function smokeRun(
  root: string,
  pm: ProjectFacts["packageManager"],
  options: { startupTimeoutMs?: number; probePath?: string; extraEnv?: Record<string, string>; argv?: string[] } = {}
): Promise<SmokeResult> {
  const { spawn } = await import("node:child_process");
  const argv = options.argv ?? (await resolveStartArgv(root, pm));
  if (!argv) {
    return { status: "unrunnable", detail: "No start script or entry file to run.", output: "" };
  }
  const port = await findFreePort();
  const env = sanitizedEnv(port, options.extraEnv);
  let command = argv[0];
  let args = argv.slice(1);
  let verbatim = false;
  if (process.platform === "win32" && ["npm", "npx", "pnpm", "yarn"].includes(command.toLowerCase())) {
    if (argv.some((a) => !/^[A-Za-z0-9_@/\\.:=+,~ -]*$/.test(a))) {
      return { status: "unrunnable", detail: "Refused unsafe start argument.", output: "" };
    }
    args = ["/d", "/s", "/c", `"${argv.join(" ")}"`];
    command = process.env.ComSpec ?? "cmd.exe";
    verbatim = true;
  }
  let output = "";
  let exited: number | null | undefined;
  const child = spawn(command, args, { cwd: root, env, shell: false, windowsHide: true, windowsVerbatimArguments: verbatim, stdio: ["ignore", "pipe", "pipe"] });
  const onData = (c: Buffer | string): void => {
    output = (output + c.toString()).slice(-20_000);
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  child.on("exit", (code) => { exited = code; });
  child.on("error", (e) => { output += `\n${e.message}`; exited = -1; });

  const kill = (): void => {
    if (child.pid === undefined || exited !== undefined) return;
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true });
    } else {
      child.kill("SIGKILL");
    }
  };

  const deadline = Date.now() + (options.startupTimeoutMs ?? 20_000);
  try {
    while (Date.now() < deadline) {
      if (exited !== undefined) break;
      try {
        const res = await fetch(`http://127.0.0.1:${port}${options.probePath ?? "/"}`, { signal: AbortSignal.timeout(1500) });
        // Any HTTP answer proves the process bound PORT.
        return { status: "listening", port, httpStatus: res.status, detail: `Answered HTTP ${res.status} on injected PORT ${port}.`, output: stripAnsi(output) };
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    const out = stripAnsi(output);
    if (exited !== undefined && exited !== 0 && ENV_CRASH.test(out)) {
      return { status: "crashed-env", port, detail: "Process exited because of missing external configuration (database/secrets); port binding could not be judged.", output: out };
    }
    return {
      status: "not-listening",
      port,
      detail: exited !== undefined ? `Process exited (code ${exited}) without answering on PORT ${port}.` : `Process kept running but never answered on PORT ${port} within ${Math.round((options.startupTimeoutMs ?? 20_000) / 1000)}s (it probably listens on a hard-coded port).`,
      output: out
    };
  } finally {
    kill();
    for (let i = 0; i < 20 && exited === undefined; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

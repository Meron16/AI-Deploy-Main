import { spawn } from "node:child_process";
import * as path from "node:path";

/**
 * Safe subprocess execution. Commands are ALWAYS an argv array. Nothing is ever
 * interpolated into a shell string, so log content / LLM output / repo content cannot
 * inject commands. On Windows, npm-style `.cmd` shims need cmd.exe; there every argument
 * is validated against a strict character allowlist first.
 */

export interface ExecOptions {
  cwd: string;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  input?: string;
  onOutput?: (chunk: string) => void;
  maxOutputChars?: number;
}

export interface ExecResult {
  success: boolean;
  exitCode: number | null;
  output: string;
  timedOut: boolean;
}

export interface CommandExecutor {
  run(argv: string[], options: ExecOptions): Promise<ExecResult>;
}

const SHIM_COMMANDS = new Set(["npm", "npx", "pnpm", "yarn", "vercel", "render", "railway", "flyctl", "fly", "netlify", "wrangler", "gcloud"]);
const SAFE_ARG = /^[A-Za-z0-9_@/\\.:=+,~ -]*$/;

export function validateArg(arg: string): boolean {
  return !/[\0\r\n]/.test(arg) && SAFE_ARG.test(arg);
}

export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\u001b\][^\u0007]*\u0007/g, "");
}

function keepHeadAndTail(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n...[output truncated]...\n${text.slice(-half)}`;
}

export class NodeExecutor implements CommandExecutor {
  constructor(private readonly extraPath: string[] = []) {}

  run(argv: string[], options: ExecOptions): Promise<ExecResult> {
    return new Promise((resolve) => {
      if (argv.length === 0 || argv.some((a) => typeof a !== "string")) {
        resolve({ success: false, exitCode: null, output: "Invalid command.", timedOut: false });
        return;
      }

      const env: NodeJS.ProcessEnv = { ...process.env, ...options.env, NO_COLOR: "1", FORCE_COLOR: "0", CI: "1" };
      const pathKey = process.platform === "win32" ? "Path" : "PATH";
      if (this.extraPath.length > 0) {
        env[pathKey] = [...this.extraPath, env[pathKey] ?? ""].filter(Boolean).join(path.delimiter);
      }

      let command = argv[0];
      let args = argv.slice(1);
      let verbatim = false;

      if (process.platform === "win32" && SHIM_COMMANDS.has(command.toLowerCase())) {
        const bad = argv.find((a) => !validateArg(a));
        if (bad !== undefined) {
          resolve({ success: false, exitCode: null, output: `Refused unsafe argument: ${JSON.stringify(bad).slice(0, 80)}`, timedOut: false });
          return;
        }
        const line = argv.map((a) => (/[ ]/.test(a) ? `"${a}"` : a)).join(" ");
        command = process.env.ComSpec ?? "cmd.exe";
        args = ["/d", "/s", "/c", `"${line}"`];
        verbatim = true;
      }

      let output = "";
      let timedOut = false;
      let settled = false;
      const maxChars = options.maxOutputChars ?? 400_000;

      const finish = (result: ExecResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve({ ...result, output: keepHeadAndTail(stripAnsi(result.output).trim(), maxChars) });
      };

      let child;
      try {
        child = spawn(command, args, {
          cwd: options.cwd,
          env,
          shell: false,
          windowsHide: true,
          windowsVerbatimArguments: verbatim,
          stdio: ["pipe", "pipe", "pipe"]
        });
      } catch (error) {
        resolve({ success: false, exitCode: null, output: error instanceof Error ? error.message : String(error), timedOut: false });
        return;
      }

      const timer = setTimeout(() => {
        timedOut = true;
        if (process.platform === "win32" && child.pid) {
          spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true });
        } else {
          child.kill("SIGKILL");
        }
      }, options.timeoutMs ?? 10 * 60 * 1000);

      const onData = (chunk: Buffer | string): void => {
        const text = chunk.toString();
        output += text;
        if (output.length > maxChars * 2) {
          output = keepHeadAndTail(output, maxChars);
        }
        options.onOutput?.(text);
      };
      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
      child.on("error", (error) => finish({ success: false, exitCode: null, output: `${output}\n${error.message}`, timedOut }));
      child.on("close", (code) =>
        finish({
          success: code === 0 && !timedOut,
          exitCode: code,
          output: timedOut ? `${output}\nCommand timed out.` : output,
          timedOut
        })
      );

      if (options.input !== undefined) {
        child.stdin?.write(options.input);
      }
      child.stdin?.end();
    });
  }
}

/**
 * Terminal mirroring prints UNTRUSTED text (build output). It must be passed as a single-quoted
 * literal: in PowerShell and POSIX shells, `'...'` never expands `$()` or backticks. Only the quote
 * character itself needs escaping.
 */
export function quoteForTerminal(text: string, platform: NodeJS.Platform = process.platform): string {
  const flat = text.replace(/[\r\n\0]/g, " ").slice(0, 400);
  return platform === "win32" ? `'${flat.replace(/'/g, "''")}'` : `'${flat.replace(/'/g, "'\\''")}'`;
}

/** Directories where globally-installed CLIs (npm -g, winget, fly) commonly live. */
export function defaultExtraPaths(): string[] {
  const extra: string[] = [];
  const { APPDATA, LOCALAPPDATA, ProgramFiles, USERPROFILE, HOME } = process.env;
  if (APPDATA) extra.push(path.join(APPDATA, "npm"));
  if (LOCALAPPDATA) {
    extra.push(path.join(LOCALAPPDATA, "npm"), path.join(LOCALAPPDATA, "Microsoft", "WinGet", "Links"));
  }
  if (ProgramFiles) extra.push(path.join(ProgramFiles, "nodejs"));
  const home = USERPROFILE ?? HOME;
  if (home) extra.push(path.join(home, ".fly", "bin"));
  return extra;
}

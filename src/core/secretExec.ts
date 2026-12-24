import { spawn } from "node:child_process";
import { CommandResult, DeployLogger } from "../types";
import { Redactor } from "./redact";

/**
 * Runs a command whose arguments contain secret values (for example `KEY=value` env pairs).
 * - argv only, no shell: nothing is interpolated, quoted or saved in shell history;
 * - never typed into a visible terminal, so the value is not echoed on screen;
 * - every logged / returned line is redacted with the given secret values.
 * The value still exists in the child's argv for the lifetime of that process (OS limitation of
 * CLIs that only accept values as arguments); it is not written to any log or file.
 */
export async function runHiddenSecretCommand(
  cwd: string,
  argv: string[],
  secrets: string[],
  logger: DeployLogger,
  options: { timeoutMs?: number; label?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<CommandResult> {
  const redactor = new Redactor();
  redactor.addEnv(Object.fromEntries(secrets.filter(Boolean).map((value, i) => [`SECRET_${i}`, value])));
  const safe = (text: string): string => redactor.redact(text.replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, ""));
  logger(`[AI Deploy] $ ${options.label ?? safe(argv.join(" "))}`);

  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    const done = (result: CommandResult): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ success: result.success, output: safe(result.output).trim() });
      }
    };
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        shell: false,
        windowsHide: true,
        env: options.env ?? process.env,
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (error) {
      resolve({ success: false, output: safe(error instanceof Error ? error.message : String(error)) });
      return;
    }
    const timer = setTimeout(() => {
      if (process.platform === "win32" && child.pid) {
        spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true });
      } else {
        child.kill("SIGKILL");
      }
      done({ success: false, output: `${output}\nCommand timed out after ${Math.round((options.timeoutMs ?? 600000) / 60000)} minutes.` });
    }, options.timeoutMs ?? 10 * 60 * 1000);
    const onData = (chunk: Buffer | string): void => {
      const text = chunk.toString();
      output += text;
      for (const line of safe(text).split(/\r?\n/)) {
        if (line.trim()) {
          logger(line);
        }
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", (error) => done({ success: false, output: `${output}\n${error.message}` }));
    child.on("close", (code) =>
      done({ success: code === 0, output: output.trim() || (code === 0 ? "Command completed." : `Command failed (exit ${code ?? 1}).`) })
    );
  });
}

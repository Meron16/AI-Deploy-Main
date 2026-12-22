import { spawn, ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { CommandResult, DeployLogger } from "../types";
import { runCommand } from "./commandRunner";
import { loadProjectEnvVars } from "./envLoader";

const PORT = Number(process.env.PORT ?? 3000) || 3000;

export async function deployWithTunnel(
  projectRoot: string,
  logger: DeployLogger,
  workspaceRoot?: string
): Promise<CommandResult> {
  logger("[AI Deploy] Cloud hosts need a paid plan — publishing backend with a free public tunnel");

  const { vars, sources } = await loadProjectEnvVars(projectRoot, workspaceRoot);
  if (sources.length > 0) {
    logger(`[AI Deploy] Tunnel will use env from: ${sources.join(", ")}`);
  }

  const build = await runCommand(projectRoot, "npm run build", logger, {
    optional: true,
    timeoutMs: 10 * 60 * 1000
  });
  if (!build.success) {
    logger("[AI Deploy] Build reported errors — still trying start in case dist/ already exists");
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...vars,
    PORT: String(PORT),
    NODE_ENV: "production"
  };

  const startCmd = await resolveStartCommand(projectRoot);
  logger(`[AI Deploy] Starting API locally: ${startCmd}`);
  const server = spawn(startCmd, {
    cwd: projectRoot,
    shell: true,
    env,
    windowsHide: true
  });

  let serverLog = "";
  const append = (chunk: Buffer | string): void => {
    const text = chunk.toString();
    serverLog += text;
    logger(text.trimEnd());
  };
  server.stdout?.on("data", append);
  server.stderr?.on("data", append);

  const listening = await waitForPort(PORT, 45000);
  if (!listening) {
    server.kill();
    return {
      success: false,
      output:
        `${serverLog}\nBackend did not start on port ${PORT}. Check DATABASE_URL in .env and run \`npm run start:prod\` in backend/.`
    };
  }

  logger(`[AI Deploy] Backend is listening on http://localhost:${PORT}`);

  const tunnel = await openPublicTunnel(projectRoot, PORT, logger);
  const combined = `${serverLog}\n${tunnel.output}`;

  if (!tunnel.success || !tunnel.url) {
    return {
      success: false,
      output: `${combined}\nCould not create a public tunnel. Frontend still works on Vercel; backend is at http://localhost:${PORT} on this machine.`
    };
  }

  logger(`[AI Deploy] Public backend URL: ${tunnel.url}`);
  logger("[AI Deploy] Keep the AI Deploy terminal open. Closing it stops the public URL.");

  return {
    success: true,
    output: `${combined}\n${tunnel.url}\nBackend live via public tunnel. Local: http://localhost:${PORT}`
  };
}

async function resolveStartCommand(projectRoot: string): Promise<string> {
  try {
    const { readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const raw = await readFile(join(projectRoot, "package.json"), "utf8");
    const pkg = JSON.parse(raw) as { scripts?: Record<string, string> };
    if (pkg.scripts?.["start:prod"]) {
      return "npm run start:prod";
    }
    if (pkg.scripts?.start) {
      return "npm run start";
    }
  } catch {
    // fall through
  }
  return "node dist/main.js";
}

function waitForPort(port: number, timeoutMs: number): Promise<boolean> {
  const started = Date.now();
  return new Promise((resolve) => {
    const tryOnce = (): void => {
      const socket = createConnection({ port, host: "127.0.0.1" }, () => {
        socket.end();
        resolve(true);
      });
      socket.on("error", () => {
        socket.destroy();
        if (Date.now() - started > timeoutMs) {
          resolve(false);
          return;
        }
        setTimeout(tryOnce, 1000);
      });
    };
    tryOnce();
  });
}

async function openPublicTunnel(
  projectRoot: string,
  port: number,
  logger: DeployLogger
): Promise<{ success: boolean; output: string; url?: string }> {
  const attempts = [
    `npx --yes localtunnel --port ${port}`,
    `npx --yes cloudflared tunnel --url http://127.0.0.1:${port}`
  ];

  for (const command of attempts) {
    logger(`[AI Deploy] Tunnel command: ${command}`);
    const result = await spawnUntilUrl(projectRoot, command, logger);
    if (result.url) {
      return { success: true, output: result.output, url: result.url };
    }
    logger(`[AI Deploy] Tunnel command failed, trying next option...`);
  }

  return { success: false, output: "No tunnel provider produced a public URL." };
}

function spawnUntilUrl(
  cwd: string,
  command: string,
  logger: DeployLogger
): Promise<{ output: string; url?: string }> {
  return new Promise((resolve) => {
    const child: ChildProcess = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true
    });

    let output = "";
    let done = false;

    const finish = (url?: string): void => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      resolve({ output, url });
    };

    const timer = setTimeout(() => finish(undefined), 90000);

    const onData = (chunk: Buffer | string): void => {
      const text = chunk.toString();
      output += text;
      logger(text.trimEnd());
      const url = extractTunnelUrl(text);
      if (url) {
        finish(url);
      }
    };

    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", (error) => {
      output += `\n${error.message}`;
      finish(undefined);
    });
    child.on("close", () => finish(undefined));
  });
}

function extractTunnelUrl(text: string): string | undefined {
  return (
    text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i)?.[0] ??
    text.match(/https:\/\/[a-z0-9-]+\.loca\.lt/i)?.[0] ??
    text.match(/your url is:\s*(https:\/\/\S+)/i)?.[1]
  );
}

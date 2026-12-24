import { defaultExtraPaths, NodeExecutor } from "../core/exec";
import { Redactor } from "../core/redact";
import { RenderApi } from "../providers/render/api";
import { RenderProvider } from "../providers/render/renderProvider";
import { runProviderDeploy } from "../providers/run";
import { CommandResult, DeployLogger } from "../types";
import { loadProjectEnvVars } from "./envLoader";

/** Set by extension.ts at activation: reads the Render API key from VS Code SecretStorage. */
let keyGetter: () => Promise<string | undefined> = async () => process.env.RENDER_API_KEY;
export function setRenderApiKeyGetter(fn: () => Promise<string | undefined>): void {
  keyGetter = fn;
}

/** True only when the user optionally stored a Render API key. Otherwise the CLI browser login is used. */
export async function hasRenderApiKey(): Promise<boolean> {
  return Boolean((await keyGetter())?.trim());
}

export const RENDER_SECRET_KEY = "aiDeploy.renderApiKey";

export async function deployWithRenderApi(projectRoot: string, logger: DeployLogger, workspaceRoot?: string): Promise<CommandResult> {
  const apiKey = (await keyGetter())?.trim();
  if (!apiKey) {
    return { success: false, output: "No Render API key is configured. Create one at https://dashboard.render.com/u/settings#api-keys and run “AI Deploy: Set Render API Key”. It is stored in VS Code Secret Storage." };
  }
  const { vars } = await loadProjectEnvVars(projectRoot, workspaceRoot);
  const redactor = new Redactor(vars);
  const provider = new RenderProvider({
    api: new RenderApi({ apiKey, redactor }),
    exec: new NodeExecutor(defaultExtraPaths()),
    redactor
  });
  const result = await runProviderDeploy(provider, { root: projectRoot, workspaceRoot, logger: (m) => logger(redactor.redact(m)), env: vars });
  return { success: result.success, output: redactor.redact(result.output) };
}

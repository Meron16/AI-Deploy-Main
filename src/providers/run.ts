import { CommandResult, DeployLogger } from "../types";
import { extractDeployUrls, pickPrimaryDeployUrl } from "../services/deployResultParser";
import { DeployContext, DeployProvider } from "./types";

/** Drives any DeployProvider through verifyAuth → configure → deploy → url and returns the legacy CommandResult shape. */
export async function runProviderDeploy(provider: DeployProvider, ctx: DeployContext): Promise<CommandResult> {
  try {
    const auth = await provider.verifyAuth();
    if (!auth.ok) {
      return { success: false, output: auth.detail };
    }
    const config = await provider.configure(ctx);
    const handle = await provider.deploy(ctx, config);
    if (handle.status.state !== "live") {
      const parts = [handle.status.detail ?? `Deployment ${handle.status.raw ?? handle.status.state}.`, handle.status.logs].filter(Boolean);
      return { success: false, output: parts.join("\n\n") };
    }
    const url = (await provider.url(handle).catch(() => undefined)) ?? pickPrimaryDeployUrl(extractDeployUrls(handle.status.detail ?? ""));
    const body = handle.status.detail ?? "Deployed.";
    return { success: true, output: url ? `${body}\n\nLive URL: ${url}` : body };
  } catch (error) {
    return { success: false, output: error instanceof Error ? error.message : String(error) };
  }
}

export type { DeployLogger };

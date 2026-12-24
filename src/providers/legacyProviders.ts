import { CommandResult } from "../types";
import { DeployContext, DeployHandle, DeployProvider, DeployStatus, ProviderConfig, ProviderId } from "./types";
import { extractDeployUrls, pickPrimaryDeployUrl } from "../services/deployResultParser";

type LegacyDeploy = (root: string, logger: (m: string) => void, workspaceRoot?: string) => Promise<CommandResult>;

/**
 * Wraps the existing CLI-driven deployers (Vercel, Fly, Railway) behind DeployProvider WITHOUT
 * changing their behaviour: deploy() calls the same function the executor always called. These
 * providers authenticate and configure inside the CLI, so verifyAuth/configure are pass-throughs.
 */
export class LegacyCliProvider implements DeployProvider {
  private readonly results = new Map<string, { result: CommandResult; url?: string }>();

  constructor(readonly id: ProviderId, private readonly run: LegacyDeploy) {}

  async verifyAuth() {
    return { ok: true, detail: `${this.id}: authentication is checked by its CLI during deploy.` };
  }

  async configure(ctx: DeployContext): Promise<ProviderConfig> {
    return { serviceName: ctx.root };
  }

  async deploy(ctx: DeployContext, config: ProviderConfig): Promise<DeployHandle & { status: DeployStatus }> {
    const result = await this.run(ctx.root, ctx.logger, ctx.workspaceRoot);
    const url = pickPrimaryDeployUrl(extractDeployUrls(result.output));
    const serviceId = String(config.serviceName);
    this.results.set(serviceId, { result, url });
    return { serviceId, status: { state: result.success ? "live" : "failed", detail: result.output } };
  }

  async status(handle: DeployHandle): Promise<DeployStatus> {
    const r = this.results.get(handle.serviceId);
    return r ? { state: r.result.success ? "live" : "failed", detail: r.result.output } : { state: "unknown" };
  }

  async url(handle: DeployHandle): Promise<string | undefined> {
    return this.results.get(handle.serviceId)?.url;
  }
}

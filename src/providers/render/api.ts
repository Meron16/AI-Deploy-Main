import { Redactor } from "../../core/redact";

/**
 * Minimal Render REST API v1 client. No SDK, no shell: credentials travel only in the
 * Authorization header, env values only in JSON bodies. Every error message is passed through
 * a Redactor so that neither the API key nor any env value can reach a log or the UI.
 */

export class RenderApiError extends Error {
  constructor(message: string, readonly status: number | undefined, readonly kind: "auth" | "rate-limit" | "client" | "server" | "network" | "timeout") {
    super(message);
    this.name = "RenderApiError";
  }
}

export interface RenderApiOptions {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  redactor?: Redactor;
  sleep?: (ms: number) => Promise<void>;
  /** Max automatic retries for 429 / 5xx / network errors. */
  maxRetries?: number;
  requestTimeoutMs?: number;
}

export interface RenderService {
  id: string;
  name: string;
  url?: string;
  ownerId?: string;
  repo?: string;
  branch?: string;
}

export interface RenderDeploy {
  id: string;
  status: string;
}

export interface CreateServiceInput {
  name: string;
  ownerId: string;
  repo: string;
  branch: string;
  rootDir?: string;
  buildCommand: string;
  startCommand: string;
  plan?: string;
  envVars?: Array<{ key: string; value: string }>;
}

const TERMINAL_OK = new Set(["live"]);
const TERMINAL_FAIL = new Set(["build_failed", "update_failed", "pre_deploy_failed", "canceled", "deactivated"]);

export function classifyRenderStatus(raw: string): "queued" | "building" | "live" | "failed" | "canceled" | "unknown" {
  if (TERMINAL_OK.has(raw)) return "live";
  if (raw === "canceled") return "canceled";
  if (TERMINAL_FAIL.has(raw)) return "failed";
  if (raw === "created") return "queued";
  if (/in_progress$/.test(raw)) return "building";
  return "unknown";
}

export class RenderApi {
  private readonly base: string;
  private readonly doFetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly redactor: Redactor;

  constructor(private readonly options: RenderApiOptions) {
    this.base = (options.baseUrl ?? "https://api.render.com/v1").replace(/\/+$/, "");
    this.doFetch = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.redactor = options.redactor ?? new Redactor();
    this.redactor.addEnv({ RENDER_API_KEY: options.apiKey });
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const maxRetries = this.options.maxRetries ?? 3;
    let lastError: RenderApiError | undefined;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.options.requestTimeoutMs ?? 30_000);
      try {
        const response = await this.doFetch(`${this.base}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${this.options.apiKey}`,
            Accept: "application/json",
            ...(body !== undefined ? { "Content-Type": "application/json" } : {})
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: controller.signal
        });
        const text = await response.text();
        if (response.ok) {
          return (text ? JSON.parse(text) : {}) as T;
        }
        const message = this.redactor.redact(`Render API ${method} ${path.split("?")[0]} → HTTP ${response.status}: ${extractMessage(text)}`);
        if (response.status === 401 || response.status === 403) {
          throw new RenderApiError(`${message}. The Render API key was rejected; run “AI Deploy: Set Render API Key”.`, response.status, "auth");
        }
        if (response.status === 429) {
          lastError = new RenderApiError(message, 429, "rate-limit");
          if (attempt < maxRetries) {
            const retryAfter = Number(response.headers.get("retry-after"));
            await this.sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 60_000) : 1000 * 2 ** attempt);
            continue;
          }
          throw lastError;
        }
        if (response.status >= 500) {
          lastError = new RenderApiError(message, response.status, "server");
          if (attempt < maxRetries) {
            await this.sleep(1000 * 2 ** attempt);
            continue;
          }
          throw lastError;
        }
        throw new RenderApiError(message, response.status, "client");
      } catch (error) {
        if (error instanceof RenderApiError) {
          throw error;
        }
        const aborted = error instanceof Error && error.name === "AbortError";
        lastError = new RenderApiError(
          this.redactor.redact(aborted ? `Render API ${method} ${path.split("?")[0]} timed out` : `Render API network error: ${error instanceof Error ? error.message : String(error)}`),
          undefined,
          aborted ? "timeout" : "network"
        );
        if (attempt < maxRetries) {
          await this.sleep(1000 * 2 ** attempt);
          continue;
        }
        throw lastError;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError ?? new RenderApiError("Render API request failed", undefined, "network");
  }

  /** Returns the first owner (workspace) the key can see. */
  async firstOwner(): Promise<{ id: string; name: string }> {
    const owners = await this.request<Array<{ owner?: { id: string; name?: string; email?: string } }>>("GET", "/owners?limit=20");
    const owner = owners[0]?.owner;
    if (!owner?.id) {
      throw new RenderApiError("This Render API key can see no workspace.", 404, "client");
    }
    return { id: owner.id, name: owner.name ?? owner.id };
  }

  async findServiceByName(name: string): Promise<RenderService | undefined> {
    const list = await this.request<Array<{ service?: Record<string, unknown> }>>("GET", `/services?name=${encodeURIComponent(name)}&limit=20`);
    for (const item of list) {
      const svc = item.service ? normalizeService(item.service) : undefined;
      if (svc && svc.name === name) {
        return svc;
      }
    }
    return undefined;
  }

  async getService(id: string): Promise<RenderService> {
    return normalizeService(await this.request<Record<string, unknown>>("GET", `/services/${encodeURIComponent(id)}`));
  }

  async createService(input: CreateServiceInput): Promise<{ service: RenderService; deployId?: string }> {
    const res = await this.request<{ service?: Record<string, unknown>; deployId?: string }>("POST", "/services", {
      type: "web_service",
      name: input.name,
      ownerId: input.ownerId,
      repo: input.repo,
      branch: input.branch,
      autoDeploy: "no",
      ...(input.rootDir ? { rootDir: input.rootDir } : {}),
      ...(input.envVars?.length ? { envVars: input.envVars } : {}),
      serviceDetails: {
        runtime: "node",
        plan: input.plan ?? "free",
        envSpecificDetails: { buildCommand: input.buildCommand, startCommand: input.startCommand }
      }
    });
    if (!res.service) {
      throw new RenderApiError("Render returned no service object.", undefined, "client");
    }
    return { service: normalizeService(res.service), deployId: res.deployId };
  }

  /** Sets (adds or overwrites) one variable without touching the others. */
  async setEnvVar(serviceId: string, key: string, value: string): Promise<void> {
    await this.request("PUT", `/services/${encodeURIComponent(serviceId)}/env-vars/${encodeURIComponent(key)}`, { value });
  }

  async triggerDeploy(serviceId: string): Promise<RenderDeploy> {
    const res = await this.request<Record<string, unknown>>("POST", `/services/${encodeURIComponent(serviceId)}/deploys`, { clearCache: "do_not_clear" });
    return { id: String(res.id ?? ""), status: String(res.status ?? "created") };
  }

  async getDeploy(serviceId: string, deployId: string): Promise<RenderDeploy> {
    const res = await this.request<Record<string, unknown>>("GET", `/services/${encodeURIComponent(serviceId)}/deploys/${encodeURIComponent(deployId)}`);
    return { id: String(res.id ?? deployId), status: String(res.status ?? "unknown") };
  }

  async latestDeploy(serviceId: string): Promise<RenderDeploy | undefined> {
    const list = await this.request<Array<{ deploy?: Record<string, unknown> }>>("GET", `/services/${encodeURIComponent(serviceId)}/deploys?limit=1`);
    const d = list[0]?.deploy;
    return d ? { id: String(d.id), status: String(d.status) } : undefined;
  }

  /** Best-effort build log excerpt for a failed deploy (redacted). Never throws. */
  async buildLogs(ownerId: string, serviceId: string, maxChars = 6000): Promise<string> {
    try {
      const res = await this.request<{ logs?: Array<{ message?: string }> }>(
        "GET",
        `/logs?ownerId=${encodeURIComponent(ownerId)}&resource=${encodeURIComponent(serviceId)}&type=build&direction=backward&limit=100`
      );
      const text = (res.logs ?? []).map((l) => l.message ?? "").reverse().join("\n");
      return this.redactor.redact(text.slice(-maxChars));
    } catch {
      return "";
    }
  }
}

function normalizeService(raw: Record<string, unknown>): RenderService {
  const details = (raw.serviceDetails ?? {}) as Record<string, unknown>;
  return {
    id: String(raw.id ?? ""),
    name: String(raw.name ?? ""),
    url: typeof details.url === "string" ? details.url : undefined,
    ownerId: typeof raw.ownerId === "string" ? raw.ownerId : undefined,
    repo: typeof raw.repo === "string" ? raw.repo : undefined,
    branch: typeof raw.branch === "string" ? raw.branch : undefined
  };
}

function extractMessage(text: string): string {
  try {
    const parsed = JSON.parse(text) as { message?: string; error?: string };
    return (parsed.message ?? parsed.error ?? text).slice(0, 300);
  } catch {
    return text.slice(0, 300);
  }
}

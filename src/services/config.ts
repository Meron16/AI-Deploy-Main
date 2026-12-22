import * as vscode from "vscode";
import { ProviderId } from "../providers/types";

export interface AiDeployConfig {
  maxRetries: number;
  useAiAnalysis: boolean;
  /** Legacy plaintext setting. Prefer the SecretStorage key set via "AI Deploy: Set AI API Key". */
  legacyApiKey: string;
  aiProvider: "openai-compatible" | "anthropic";
  aiBaseUrl: string;
  aiModel: string;
  verifyWithTests: boolean;
  backendProvider: "auto" | ProviderId;
  frontendProvider: "auto" | ProviderId;
  allowPaidProviders: boolean;
  allowTunnelFallback: boolean;
  priceInputPerMillion: number;
  priceOutputPerMillion: number;
}

export const SECRET_KEY = "aiDeploy.apiKey";

export function getAiDeployConfig(): AiDeployConfig {
  const config = vscode.workspace.getConfiguration("aiDeploy");
  const provider = config.get<"openai-compatible" | "anthropic">("aiProvider", "openai-compatible");
  const base = config.get<string>("openAiBaseUrl", "").trim();
  const model = config.get<string>("openAiModel", "").trim();
  return {
    maxRetries: Math.max(1, config.get<number>("maxRetries", 5)),
    useAiAnalysis: config.get<boolean>("useAiAnalysis", true),
    legacyApiKey: config.get<string>("openAiApiKey", "").trim(),
    aiProvider: provider,
    aiBaseUrl: (base || (provider === "anthropic" ? "https://api.anthropic.com" : "https://api.openai.com/v1")).replace(/\/$/, ""),
    aiModel: model || (provider === "anthropic" ? "claude-sonnet-5-5" : "gpt-4o-mini"),
    verifyWithTests: config.get<boolean>("verifyWithTests", false),
    backendProvider: config.get<"auto" | ProviderId>("backendProvider", "auto"),
    frontendProvider: config.get<"auto" | ProviderId>("frontendProvider", "auto"),
    allowPaidProviders: config.get<boolean>("allowPaidProviders", false),
    allowTunnelFallback: config.get<boolean>("allowTunnelFallback", false),
    priceInputPerMillion: config.get<number>("priceInputPerMillionTokens", 0),
    priceOutputPerMillion: config.get<number>("priceOutputPerMillionTokens", 0)
  };
}

export async function resolveApiKey(context: vscode.ExtensionContext): Promise<string> {
  const stored = await context.secrets.get(SECRET_KEY);
  return (stored ?? process.env.AI_DEPLOY_API_KEY ?? getAiDeployConfig().legacyApiKey ?? "").trim();
}

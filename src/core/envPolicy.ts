/**
 * Environment-variable policy: what may be sent to which kind of host, and what a project
 * needs. Pure functions — no I/O — so the rules are unit-tested.
 */

export const CLIENT_PREFIXES = ["VITE_", "NEXT_PUBLIC_", "REACT_APP_", "NUXT_PUBLIC_", "PUBLIC_", "GATSBY_", "EXPO_PUBLIC_"];
export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SERVER_SECRET = /SECRET|PASSWORD|PASSWD|PRIVATE|DATABASE_URL|DB_URL|JWT|SESSION|ENCRYPTION|SERVICE_ROLE|WEBHOOK/i;

export function isClientVar(key: string): boolean {
  return CLIENT_PREFIXES.some((p) => key.toUpperCase().startsWith(p));
}

export function looksLikeServerSecret(key: string): boolean {
  return SERVER_SECRET.test(key);
}

export interface EnvSelection {
  send: Record<string, string>;
  /** Variables withheld, with the reason. Values are never included. */
  withheld: Array<{ key: string; reason: string }>;
}

/**
 * Pick the variables that may be synced to a FRONTEND host.
 * - Static/SPA frontends (Vite/CRA/Vue): only client-prefixed variables, because only those are
 *   meant to reach a browser bundle. Backend secrets are never sent.
 * - Full-stack frameworks with server code (Next/Nuxt): the frontend project's OWN variables
 *   may be sent, but secret-looking client-prefixed variables are withheld (they would be public).
 */
export function selectFrontendEnv(vars: Record<string, string>, serverSide: boolean): EnvSelection {
  const send: Record<string, string> = {};
  const withheld: EnvSelection["withheld"] = [];
  for (const [key, value] of Object.entries(vars)) {
    if (!ENV_KEY_RE.test(key) || !value.trim()) {
      continue;
    }
    if (/^(PORT|NODE_ENV|VERCEL_.*|RAILWAY_.*|FLY_.*|RENDER_.*)$/i.test(key)) {
      continue;
    }
    if (isClientVar(key)) {
      if (looksLikeServerSecret(key)) {
        withheld.push({ key, reason: "client-prefixed variable looks like a secret and would be public in the browser bundle" });
      } else {
        send[key] = value;
      }
    } else if (serverSide && !looksLikeServerSecret(key)) {
      send[key] = value;
    } else if (serverSide) {
      // Server-side frameworks legitimately need their own secrets, but only from the frontend project's own env files.
      send[key] = value;
    } else {
      withheld.push({ key, reason: "not client-prefixed; backend variables are not sent to a static frontend host" });
    }
  }
  return { send, withheld };
}

export function selectBackendEnv(vars: Record<string, string>): Record<string, string> {
  const send: Record<string, string> = {};
  for (const [key, value] of Object.entries(vars)) {
    if (!ENV_KEY_RE.test(key) || !value.trim()) {
      continue;
    }
    if (/^(PORT|NODE_ENV|VERCEL_.*|RAILWAY_.*|FLY_.*|RENDER_.*)$/i.test(key)) {
      continue;
    }
    send[key] = value;
  }
  return send;
}

/** Names of the frontend variable that most plausibly carries the backend URL. */
export function guessApiUrlVariable(usedVars: string[]): string | undefined {
  const candidates = usedVars.filter((v) => isClientVar(v) && /(API|BACKEND|SERVER|BASE).*URL|API_(BASE|HOST|ENDPOINT)/i.test(v));
  return candidates.length === 1 ? candidates[0] : undefined;
}

export interface EnvFinding {
  level: "error" | "warning" | "info";
  message: string;
}

export function analyzeEnvironment(input: {
  usedByBackend: string[];
  usedByFrontend: string[];
  definedBackend: string[];
  definedFrontend: string[];
  envFileTracked: boolean;
  envIgnored: boolean;
}): EnvFinding[] {
  const findings: EnvFinding[] = [];
  const have = new Set(input.definedBackend.map((k) => k.toUpperCase()));
  const missing = input.usedByBackend.filter((v) => !have.has(v.toUpperCase()) && !/^(PORT|NODE_ENV|CI|HOME|PATH)$/i.test(v));
  if (missing.length > 0) {
    findings.push({ level: "warning", message: `Backend code reads ${missing.join(", ")} but no .env file defines ${missing.length > 1 ? "them" : "it"} (values are never shown).` });
  }
  for (const v of input.usedByFrontend) {
    if (isClientVar(v) && looksLikeServerSecret(v)) {
      findings.push({ level: "error", message: `${v} is client-prefixed but looks like a secret — it would be exposed in the browser bundle.` });
    }
    if (!isClientVar(v) && /^[A-Z_]+$/.test(v) && looksLikeServerSecret(v)) {
      findings.push({ level: "error", message: `Frontend code reads backend secret ${v}; it must stay on the server.` });
    }
  }
  for (const k of input.definedFrontend) {
    if (isClientVar(k) && looksLikeServerSecret(k)) {
      findings.push({ level: "error", message: `${k} in the frontend .env looks like a secret and would be public.` });
    }
  }
  if (input.envFileTracked) {
    findings.push({ level: "error", message: ".env is tracked by git — secrets may already be in your repository history. Untrack it and rotate the credentials." });
  } else if (!input.envIgnored && (input.definedBackend.length > 0 || input.definedFrontend.length > 0)) {
    findings.push({ level: "warning", message: ".env is not listed in .gitignore; add it so secrets are never committed." });
  }
  return findings;
}

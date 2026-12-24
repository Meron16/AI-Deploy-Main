/**
 * Secret redaction. Every string that leaves the machine (LLM prompts) or lands in a log
 * must pass through a Redactor. Known secret VALUES (from .env) are replaced exactly, and
 * well-known token shapes are replaced even when they were never in a .env file.
 */

const PATTERNS: Array<[RegExp, string]> = [
  // Personal data: account emails (printed by `whoami` commands) and OS user names in home paths.
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g, "[REDACTED_EMAIL]"],
  [/\b([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s"']+/gi, "$1[user]"],
  [/(\/(?:Users|home)\/)[^\/\s"']+/g, "$1[user]"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
  [/\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?):\/\/)[^\s:@/]+:[^\s@/]+@/gi, "$1[REDACTED]@"],
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/g, "[REDACTED_API_KEY]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[REDACTED_GITHUB_TOKEN]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[REDACTED_JWT]"],
  [/\b(?:rnd|vcp|xox[bpa])[_-][A-Za-z0-9_-]{16,}/g, "[REDACTED_TOKEN]"],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, "$1[REDACTED]"],
  [
    /((?:secret|password|passwd|token|api[_-]?key|authorization|private[_-]?key)["']?\s*[:=]\s*["']?)([^\s"',;]{6,})/gi,
    "$1[REDACTED]"
  ]
];

export function isSensitiveKey(key: string): boolean {
  return /SECRET|PASSWORD|PASSWD|TOKEN|KEY|DATABASE|PRIVATE|CREDENTIAL|AUTH|DSN|URL$/i.test(key) &&
    !/^(PUBLIC|NEXT_PUBLIC|VITE)_.*(URL)$/i.test(key);
}

export class Redactor {
  private values: string[] = [];

  constructor(envVars: Record<string, string> = {}) {
    this.addEnv(envVars);
  }

  addEnv(envVars: Record<string, string>): void {
    const next = new Set(this.values);
    for (const [key, raw] of Object.entries(envVars)) {
      const value = raw.trim();
      const minLength = isSensitiveKey(key) ? 4 : 8;
      if (value.length >= minLength && !/^(true|false|null|undefined|production|development|test)$/i.test(value)) {
        next.add(value);
      }
    }
    this.values = [...next].sort((a, b) => b.length - a.length);
  }

  redact(text: string): string {
    let out = text;
    for (const value of this.values) {
      if (out.includes(value)) {
        out = out.split(value).join("[REDACTED]");
      }
    }
    for (const [pattern, replacement] of PATTERNS) {
      out = out.replace(pattern, replacement);
    }
    return out;
  }
}

/** Files that must never be read into a prompt or modified by a repair. */
export function isSecretFile(relPath: string): boolean {
  const base = relPath.replace(/\\/g, "/").split("/").pop() ?? "";
  return (
    /^\.env(\..*)?$/i.test(base) && !/\.(example|sample|template)$/i.test(base) ||
    /\.(pem|key|p12|pfx|jks|keystore)$/i.test(base) ||
    /^id_(rsa|dsa|ecdsa|ed25519)$/.test(base) ||
    /^(credentials|secrets?)(\.\w+)?$/i.test(base) ||
    base === ".npmrc.local"
  );
}

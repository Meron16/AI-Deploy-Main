import { ProviderCapabilities, ProviderId } from "./types";

/**
 * Honest capability catalog. Providers on the roadmap (Netlify, Cloudflare Pages, Cloud Run,
 * Elastic Beanstalk) are deliberately NOT listed: a provider appears here only once its
 * integration code exists. None are marked "verified" until run against a real account.
 */
export const CATALOG: Record<ProviderId, ProviderCapabilities> = {
  render: {
    id: "render",
    label: "Render",
    status: "experimental",
    kinds: ["backend", "fullstack"],
    runtimes: ["express", "nestjs", "fastify", "node.js"],
    freeTier: "free",
    websockets: true,
    persistentDisk: false,
    backgroundWorkers: false,
    needsGitRemote: true,
    coldStarts: true,
    cli: { command: "render", authCheck: ["render", "whoami", "-o", "json", "--confirm"] },
    notes: "Free web service sleeps after inactivity; builds from your GitHub/GitLab repo."
  },
  railway: {
    id: "railway",
    label: "Railway",
    status: "experimental",
    kinds: ["backend", "fullstack"],
    runtimes: ["express", "nestjs", "fastify", "node.js", "next.js"],
    freeTier: "free-trial-or-card",
    websockets: true,
    persistentDisk: true,
    backgroundWorkers: true,
    needsGitRemote: false,
    coldStarts: false,
    cli: { command: "railway", authCheck: ["railway", "whoami"] },
    notes: "Trial/paid plan required; supports volumes, workers and managed Postgres."
  },
  fly: {
    id: "fly",
    label: "Fly.io",
    status: "experimental",
    kinds: ["backend", "fullstack"],
    runtimes: ["express", "nestjs", "fastify", "node.js", "next.js"],
    freeTier: "free-trial-or-card",
    websockets: true,
    persistentDisk: true,
    backgroundWorkers: true,
    needsGitRemote: false,
    coldStarts: false,
    cli: { command: "flyctl", authCheck: ["flyctl", "auth", "whoami"] },
    notes: "Requires a payment method on file; supports volumes, workers and many regions."
  },
  vercel: {
    id: "vercel",
    label: "Vercel",
    status: "experimental",
    kinds: ["frontend", "fullstack"],
    runtimes: ["next.js", "vite", "vite+react", "react", "create-react-app", "nuxt", "vue"],
    freeTier: "free",
    websockets: false,
    persistentDisk: false,
    backgroundWorkers: false,
    needsGitRemote: false,
    coldStarts: false,
    cli: { command: "vercel", authCheck: ["vercel", "whoami"] },
    notes: "Best for Next.js and static/SPA frontends; no long-lived servers or WebSockets."
  },
  tunnel: {
    id: "tunnel",
    label: "Cloudflare quick tunnel (this machine)",
    status: "local-only",
    kinds: ["backend"],
    runtimes: ["express", "nestjs", "fastify", "node.js"],
    freeTier: "free",
    websockets: true,
    persistentDisk: true,
    backgroundWorkers: true,
    needsGitRemote: false,
    coldStarts: false,
    cli: { command: "cloudflared", authCheck: [] },
    notes: "Exposes your own computer to the internet while it stays on. Demo use only; never chosen automatically."
  }
};

export const ALL_PROVIDERS = Object.values(CATALOG);

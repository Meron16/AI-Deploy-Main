import * as fs from "node:fs/promises";
import * as path from "node:path";
import { RepoIndex } from "./repoIndex";

export type ServiceClass = "backend" | "frontend" | "fullstack" | "unknown";

export interface ServiceClassification {
  kind: ServiceClass;
  framework: string;
  /** Human-readable evidence so the decision can be audited and corrected. */
  evidence: string[];
  confidence: "high" | "medium" | "low";
}

const BACKEND_FW: Array<[string, string]> = [["@nestjs/core", "nestjs"], ["express", "express"], ["fastify", "fastify"], ["koa", "koa"], ["@hapi/hapi", "hapi"], ["hono", "hono"], ["@trpc/server", "trpc"]];
const FRONTEND_FW: Array<[string, string]> = [["next", "next.js"], ["nuxt", "nuxt"], ["react-scripts", "create-react-app"], ["vite", "vite"], ["@angular/core", "angular"], ["svelte", "svelte"], ["astro", "astro"], ["vue", "vue"], ["react", "react"], ["@remix-run/react", "remix"]];
const SERVERLESS_FULLSTACK = new Set(["next.js", "nuxt", "remix", "astro"]);

async function exists(p: string): Promise<boolean> {
  return fs.access(p).then(() => true, () => false);
}

export async function classifyService(root: string, index?: RepoIndex): Promise<ServiceClassification> {
  let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts?: Record<string, string> };
  try {
    pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
  } catch {
    return { kind: "unknown", framework: "unknown", evidence: ["no package.json at this root"], confidence: "low" };
  }
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const evidence: string[] = [];
  const backend = BACKEND_FW.find(([d]) => d in deps);
  const frontend = FRONTEND_FW.find(([d]) => d in deps);
  if (backend) evidence.push(`server framework dependency: ${backend[0]}`);
  if (frontend) evidence.push(`UI framework dependency: ${frontend[0]}`);

  const hasIndexHtml = (await exists(path.join(root, "index.html"))) || (await exists(path.join(root, "public", "index.html")));
  if (hasIndexHtml) evidence.push("index.html entry page");
  const listens = (index?.listenCalls.length ?? 0) > 0;
  if (listens) evidence.push(`server .listen() call in ${index?.listenCalls[0].file}`);
  if ((index?.routeCount ?? 0) > 0) evidence.push(`${index?.routeCount} HTTP route handlers`);
  if ("pg" in deps || "typeorm" in deps || "mongoose" in deps || "@prisma/client" in deps) evidence.push("database client dependency");
  const usesBrowserApis = [...(index?.files.keys() ?? [])].some((f) => /\.(tsx|jsx|vue|svelte)$/.test(f));
  if (usesBrowserApis) evidence.push("component files (.tsx/.jsx/.vue/.svelte)");

  if (frontend && SERVERLESS_FULLSTACK.has(frontend[1])) {
    return { kind: "fullstack", framework: frontend[1], evidence, confidence: "high" };
  }
  if (backend && frontend && usesBrowserApis) {
    return { kind: "fullstack", framework: `${frontend[1]} + ${backend[1]}`, evidence, confidence: "medium" };
  }
  if (backend && !usesBrowserApis) {
    return { kind: "backend", framework: backend[1], evidence, confidence: listens || (index?.routeCount ?? 0) > 0 ? "high" : "medium" };
  }
  if (frontend) {
    return { kind: "frontend", framework: frontend[1], evidence, confidence: hasIndexHtml || usesBrowserApis ? "high" : "medium" };
  }
  if (listens || pkg.scripts?.start) {
    return { kind: "backend", framework: "node.js", evidence: [...evidence, "has a start script / listens on a port"], confidence: "low" };
  }
  return { kind: "unknown", framework: "unknown", evidence, confidence: "low" };
}

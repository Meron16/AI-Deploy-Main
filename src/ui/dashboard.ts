import * as vscode from "vscode";
import { defaultExtraPaths, NodeExecutor } from "../core/exec";
import { MetricsStore } from "../repair/metrics";
import { getAiDeployConfig, SECRET_KEY } from "../services/config";
import { RENDER_SECRET_KEY } from "../services/renderApiDeployer";
import { detectProjectType } from "../services/projectDetector";
import { validateProject } from "../services/validation";

export interface DeployRecord {
  at: string;
  ok: boolean;
  lines: string[];
}
const HISTORY_KEY = "aiDeploy.history";

export function recordDeploy(context: vscode.ExtensionContext, rec: DeployRecord): Thenable<void> {
  const all = context.workspaceState.get<DeployRecord[]>(HISTORY_KEY, []);
  return context.workspaceState.update(HISTORY_KEY, [rec, ...all].slice(0, 20));
}

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

export class Dashboard {
  static current: Dashboard | undefined;
  private readonly panel: vscode.WebviewPanel;

  static show(context: vscode.ExtensionContext): void {
    if (Dashboard.current) {
      Dashboard.current.panel.reveal();
      void Dashboard.current.refresh(false);
      return;
    }
    Dashboard.current = new Dashboard(context);
  }

  private constructor(private readonly context: vscode.ExtensionContext) {
    this.panel = vscode.window.createWebviewPanel("aiDeployDashboard", "AI Deploy", vscode.ViewColumn.One, { enableScripts: true });
    this.panel.onDidDispose(() => { Dashboard.current = undefined; });
    this.panel.webview.onDidReceiveMessage((m: { command?: string }) => {
      const allowed: Record<string, string> = {
        deploy: "ai-deploy.deployProject",
        setAiKey: "ai-deploy.setApiKey",
        setRenderKey: "ai-deploy.setRenderApiKey",
        metrics: "ai-deploy.showMetrics"
      };
      if (m.command === "refresh") void this.refresh(false);
      else if (m.command === "validate") void this.refresh(true);
      else if (m.command && allowed[m.command]) void vscode.commands.executeCommand(allowed[m.command]).then(() => this.refresh(false));
    });
    void this.refresh(false);
  }

  async refresh(runBuild: boolean): Promise<void> {
    this.panel.webview.html = this.html(`<p class="muted">${runBuild ? "Running the real build…" : "Analyzing project…"}</p>`);
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) {
      this.panel.webview.html = this.html(`<p>Open a project folder, then reopen this panel.</p>`);
      return;
    }
    let body = "";
    try {
      const detection = await detectProjectType(root);
      const settings = getAiDeployConfig();
      const report = await validateProject(root, detection, new NodeExecutor(defaultExtraPaths()), {
        allowPaid: settings.allowPaidProviders,
        runBuild,
        preferred: { backend: settings.backendProvider, frontend: settings.frontendProvider }
      });
      const m = await new MetricsStore(root).summary();
      const pct = (v: number | null): string => (v === null ? "n/a" : `${Math.round(v * 100)}%`);
      const hasAi = Boolean(await this.context.secrets.get(SECRET_KEY));
      const hasRender = Boolean(await this.context.secrets.get(RENDER_SECRET_KEY));
      const errors = report.findings.filter((f) => f.level === "error").length;
      const warnings = report.findings.filter((f) => f.level === "warning").length;
      const history = this.context.workspaceState.get<DeployRecord[]>(HISTORY_KEY, []);

      body += `<section><h2>Project</h2><p><b>${esc(detection.projectType)}</b> · ${esc(detection.framework)} · layout: ${esc(detection.layout.kind)}</p>`;
      body += `<p class="muted">${errors} error(s), ${warnings} warning(s)${runBuild ? " (full build ran)" : " — build not run; click “Validate with build”"}</p></section>`;
      body += `<section><h2>Services &amp; recommended host</h2><table><tr><th>Service</th><th>Kind</th><th>Recommended</th><th>Why</th></tr>`;
      for (const s of report.services) {
        const rec = s.recommendation;
        const top = rec.ranked.find((r) => r.id === rec.chosen);
        body += `<tr><td>${esc(s.label)}</td><td>${esc(s.kind)}</td><td>${esc(rec.chosen ?? "none")}</td><td>${esc((top?.reasons ?? rec.rejected.map((r) => `${r.id}: ${r.reason}`)).slice(0, 3).join("; "))}</td></tr>`;
      }
      body += `</table></section><section><h2>Findings</h2>`;
      body += report.findings.length ? `<ul>${report.findings.map((f) => `<li class="${f.level}"><b>${esc(f.level)}</b> [${esc(f.area)}] ${esc(f.message)}</li>`).join("")}</ul>` : "<p>No findings.</p>";
      body += `</section><section><h2>Repair metrics (local)</h2><p>${m.sessions} session(s) · repair success ${pct(m.repairSuccessRate)} · regression ${pct(m.regressionRate)} · tokens ${m.totalTokens}</p></section>`;
      body += `<section><h2>Recent deployments</h2>${history.length ? history.map((h) => `<div class="${h.ok ? "ok" : "error"}"><b>${h.ok ? "✔" : "✖"}</b> ${esc(h.at)}<br>${h.lines.map(esc).join("<br>")}</div>`).join("") : "<p class='muted'>None yet.</p>"}</section>`;
      body += `<section><h2>Setup</h2><p>AI repair key: <b>${hasAi ? "stored (Secret Storage)" : "not set — only deterministic repairs"}</b> · Render: <b>${hasRender ? "REST API key stored" : "CLI browser login (render login)"}</b></p></section>`;
    } catch (error) {
      body = `<p class="error">Could not analyze this folder: ${esc(error instanceof Error ? error.message : String(error))}</p>`;
    }
    this.panel.webview.html = this.html(body);
  }

  private html(body: string): string {
    const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:16px 24px;max-width:960px}
h1{margin:0 0 4px}h2{border-bottom:1px solid var(--vscode-panel-border);padding-bottom:4px;margin-top:24px}
.muted{opacity:.7}.bar{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}
button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:0;padding:6px 14px;cursor:pointer;border-radius:2px}
button.secondary{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid var(--vscode-panel-border);padding:6px;text-align:left;vertical-align:top}
li.error,.error{color:var(--vscode-errorForeground)}li.warning{color:var(--vscode-editorWarning-foreground)}div.ok,div.error{margin:6px 0}ul{padding-left:18px}
</style></head><body>
<h1>🚀 AI Deploy</h1><p class="muted">Validate, self-heal and deploy backend, frontend or fullstack apps.</p>
<div class="bar"><button data-c="deploy">Deploy project</button><button class="secondary" data-c="validate">Validate with build</button><button class="secondary" data-c="refresh">Refresh</button><button class="secondary" data-c="setAiKey">Set AI key</button><button class="secondary" data-c="setRenderKey">Render API key (optional)</button><button class="secondary" data-c="metrics">Show metrics</button></div>
${body}
<script nonce="${nonce}">const v=acquireVsCodeApi();document.querySelectorAll('button[data-c]').forEach(b=>b.addEventListener('click',()=>v.postMessage({command:b.dataset.c})));</script>
</body></html>`;
  }
}

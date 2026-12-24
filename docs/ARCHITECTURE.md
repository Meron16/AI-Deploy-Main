# AI Deploy — architecture, assessment and roadmap

Status as of v0.6.0 + the 2026-12-22 work below (90 tests). Statements here are limited to what is implemented and tested in this repository.

## 1. Architecture

```
extension.ts            VS Code UI: progress notification, cancel, approval dialogs, commands
 ├─ services/           orchestration + provider CLIs (legacy deployers, wrapped by the new flow)
 │    deploymentPreparation  → install deps, run repair engine on each deploy root BEFORE deploying
 │    selfHealingDeployer    → deploy → on failure: classify → repair engine → verified retry
 │    validation             → read-only project report (Validate Project)
 │    repairRunner           → wires config + SecretStorage + redactor into the engine
 ├─ repair/             the autonomous repair engine (no vscode import → fully unit-testable)
 │    errorClassifier   raw logs → structured Diagnostics (category, domain, stable fingerprint)
 │    deterministic     rule-based repairs + static post-checks (no AI needed)
 │    context           bounded, redacted, injection-flagged context retrieval for the model
 │    model             RepairModel interface + OpenAI-compatible / Anthropic clients, strict schema validation
 │    policy            closed command set + package allowlist (+ npm registry existence check)
 │    patch             planEdits (in-memory) → reviewChanges (safety gate) → writeChanges
 │    checkpoint        byte-exact snapshot/restore of only the touched files
 │    verifier          runs the project's real build (and optionally tests)
 │    repairEngine      the lifecycle loop, history, bounded attempts, metrics
 ├─ analysis/repoIndex  import graph, importers, env-var usage, listen calls, entry points, Prisma models
 ├─ providers/          capability catalog, requirement gathering, recommender (rejects incompatible/paid)
 └─ core/               safe exec (argv only), redaction, env policy, HTTP health check
```

### Repair lifecycle

`classify → (deterministic plan | model plan) → validate commands/packages → compute edits in memory → safety review → [approval] → checkpoint → apply → verify with the real toolchain → accept | roll back`.

Acceptance outcomes: **resolved** (build passes), **partial** (target errors fixed, newly *visible* errors elsewhere), **no-progress** / **regressed** / **rejected** / **failed-to-apply** / **declined** (all rolled back or never applied). A new error appearing in a file the patch touched, or an increase in TypeScript errors, counts as a regression. Optional test-baseline gate (`aiDeploy.verifyWithTests`).

The engine is provider-independent: it takes a `CommandExecutor` and an optional `RepairModel`. Cloud logs enter as `seedOutput`; config-type problems the build cannot observe (port binding, start script, output directory, Prisma generate) are verified by static post-checks, and reported as such.

## 2. Feature-completion assessment

| Area | State | Evidence |
|---|---|---|
| Error classification (TS, imports, bundlers, Prisma, env, ports, scripts, npm, DB, billing, auth, OOM) | **Done** | `classifier.test.ts` |
| Deterministic repair (deps, @types, Prisma, peer deps, lockfile, start script, port, output dir) | **Done** | engine + validation tests; real npm e2e run manually |
| AI source repair with checkpoint/verify/rollback | **Done, model untested live** | real-`tsc` tests with a *scripted* model; no live LLM call has been made |
| Safety review gate / rollback / history / bounded retries | **Done** | `safety.test.ts`, `engine.test.ts` |
| Repo indexing + context retrieval | **Done (JS/TS)** | import graph, dependents, env usage; alias support limited to `@/`, `~/` |
| Provider abstraction + recommendation | **Done**: `DeployProvider` interface (`providers/types.ts`); Render implements it natively, Vercel/Fly/Railway are unchanged CLI deployers wrapped by `LegacyCliProvider` | `provider-contract.test.ts`, `env-providers.test.ts` |
| Render REST API deployer | **Done against a mock server; never run against real Render.** create/update, per-key env PUT, trigger deploy, poll, URL, redacted build logs; key in SecretStorage (`AI Deploy: Set Render API Key`); 401/429-retry/5xx/timeout/build-failed covered; asserts no env value or key in logs, argv or URLs | `render-api.test.ts` |
| Providers: Render, Railway, Fly, Vercel | **Experimental — never run against a real account in this repo.** No catalog entry is `verified`; flipping one requires a real deployment probed over HTTP, a date in `providers/catalog.ts` and evidence here | mocked tests only |
| Providers: Netlify, Cloudflare Pages, Cloud Run, Elastic Beanstalk | **Not implemented** (deliberately not listed) | — |
| Fullstack orchestration order, URL wiring, post-deploy health check | **Done** (mocked deployers; health check tested against a real local server) | `orchestration.test.ts`, `health.test.ts` |
| Env management (separation, redaction, no frontend secret leak, stdin transport) | **Done for Vercel/Fly/Railway sync paths** | `env-providers.test.ts` |
| Validate Project | **Done** | `validation.test.ts` |
| No Docker | **Done** (all Docker code and the Docker command removed) | `grep -ri docker src` |
| Metrics (success/failure/regression/time/tokens/cost) | **Recorded locally**; cost needs user-supplied token prices | `metrics.ts` |
| Monorepo support | **Done**: npm/yarn `workspaces`, `pnpm-workspace.yaml` (with `!` negation), lerna; turbo/nx detected; each package classified with `classifyService`; backend/frontend picked from evidence, not folder names; detector falls back to it; the repo index records sibling-workspace imports | `workspaces.test.ts` |
| Runtime smoke verification | **Done**: `smokeRun` starts the app on a free port with a sanitized env (no inherited secrets), probes it, kills the tree; DB/secret crashes are "inconclusive", not blamed on the code; the engine uses it to verify port and start-script repairs | `smoke.test.ts` (incl. a real port repair verified by running the app) |
| Live-model eval harness | **Harness + 9 fixtures done; live-model numbers NOT measured** (no credits, no local/free endpoint available). Deterministic baseline committed | `docs/EVAL-REPORT.md`, `eval-harness.test.ts` |
| Disposable-repo E2E on real cloud accounts | **Not done — needs credentials** | — |

## 3. Security assessment

Fixed in this version (each was reproduced before fixing):

1. **Command injection via the auto-fix allowlist** — prefix match let `npm install; <anything>` through. Now an exact-pattern allowlist that refuses every shell metacharacter; package installs only for already-declared dependencies (upgrade) or via the repair policy.
2. **PowerShell injection from build logs** — terminal mirroring used `Write-Host "<log line>"`; `$(…)` in a log line executed. Now single-quoted literals (`quoteForTerminal`, tested).
3. **Shell injection through `.env` values** (Vercel sync, Fly secrets) — now stdin transport, key-name validation.
4. **Backend secrets pushed to the frontend host** (workspace-root `.env` merged into Vercel) — now only client-prefixed variables for static frontends; only the frontend's own env files for Next/Nuxt.
5. **Untrusted git remote/branch interpolated into a Render command** — validated against strict patterns.
6. **LLM prompt injection / unsafe fixes** — closed edit/command schema, package traceability + registry check, safety review gate, repo content wrapped as data and flagged, `.env`/keys never sent, redaction on all prompts and logs.
7. **Plaintext API key in settings** — Secret Storage via a command; the old setting is deprecated.
8. **Silent exposure of the developer's machine** — the tunnel fallback was automatic after two failures; now opt-in (`aiDeploy.allowTunnelFallback`).
9. **Legacy fixers modifying `.env` and overwriting an existing `start` script** — removed / made add-only.

Known remaining risks:

* **Secrets and the terminal.** Vercel, Railway and Fly send env values on stdin (never on a command line). The default Render path (CLI, `render login`) passes `KEY=value` pairs through `runSecretCommand` (`core/secretExec.ts`): argv only, no shell, never typed into the visible terminal or shell history, and every logged line is redacted. Residual exposure: the value is in that one child process's argv while it runs (the Render CLI offers no stdin form). Storing a Render API key switches to the REST path, where values only appear in HTTPS bodies. Everything echoed to the output channel or terminal also passes the `Redactor`, which now masks account emails (from `whoami`) and OS user names in home paths. Tests: `secret-exec.test.ts`. The real-account check ("redeploy the trial repo, confirm no env value appears in any terminal or log") is still to do.
* Installed packages' install scripts run with your privileges (standard npm behaviour; mitigated only by the registry-existence + traceability checks).
* Redaction is pattern + known-value based; a secret that is neither in `.env` nor shaped like a known token can reach the model if it appears in a source file. Use a self-hosted endpoint (`aiDeploy.openAiBaseUrl`) for code that must not leave your infrastructure.
* `node_modules` changes are not rolled back (additive; package.json/lockfile are).

## 4. Technical weaknesses (honest list)

1. No provider has been run end-to-end against a real account; CLI flags in `renderDeployer`/`flyDeployer`/`railwayEnvHelper` are unverified against current CLI versions.
2. AI repair has been verified with a scripted model only. Repair accuracy on real LLM output is **unmeasured**; the harness (`npm run eval`) exists, it just has not been pointed at a model yet.
3. ~~No runtime smoke step~~ — added (`smokeRun`). It cannot judge apps that need a live database/secrets at boot (reported as inconclusive).
4. Context retrieval is import-graph based for JS/TS; no symbol-level retrieval, no non-Node runtimes.
5. Legacy `deploymentInsight` regexes remain for provider-level hints (Railway-centric wording).
6. Single VS Code workspace folder. Workspace packages are resolved, but per-service provider config is not yet persisted in `.ai-deploy/config.json`.
7. The Vercel/Fly/Railway deployers are still shell-string based (see above).

## 5. Remaining work (needs credentials or a model; nothing below is claimed done)

1. **Render real check** — redeploy a disposable repo with a real API key; confirm the service goes live, probe the URL with `verifyHttp`, and grep terminal/log output for env values. Then set `render.status = "verified"` + `verifiedOn` in `providers/catalog.ts` and paste the evidence here.
2. **Vercel real check** with a disposable Vite/Next repo (verify `selectFrontendEnv` keeps backend secrets out of the bundle) → flip status with a date, or fix.
3. **Fullstack e2e**: Express backend on Render → Vite frontend on Vercel with the backend URL wired through `configureFrontend`.
4. **Live-model eval**: point `npm run eval` at Ollama or a free-tier endpoint (confirm current free limits first); for every failed fixture decide prompt (`model.ts`) / context (`context.ts`) / safety gate, and add a regression test per fix.
5. Stretch, only after the above: Netlify, then Cloudflare Pages; symbol-level retrieval; Python/Go. Railway and Fly stay experimental.

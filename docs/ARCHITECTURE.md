# AI Deploy — architecture, assessment and roadmap

Status as of v0.6.0. Statements here are limited to what is implemented and tested in this repository.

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
| Provider abstraction + recommendation | **Catalog + recommender done**; deployers are still the legacy CLI wrappers behind it | `env-providers.test.ts` |
| Providers: Render, Railway, Fly, Vercel | **Experimental — never run against a real account here** | mocked orchestration tests only |
| Providers: Netlify, Cloudflare Pages, Cloud Run, Elastic Beanstalk | **Not implemented** (deliberately not listed) | — |
| Fullstack orchestration order, URL wiring, post-deploy health check | **Done** (mocked deployers; health check tested against a real local server) | `orchestration.test.ts`, `health.test.ts` |
| Env management (separation, redaction, no frontend secret leak, stdin transport) | **Done for Vercel/Fly/Railway sync paths** | `env-providers.test.ts` |
| Validate Project | **Done** | `validation.test.ts` |
| No Docker | **Done** (all Docker code and the Docker command removed) | `grep -ri docker src` |
| Metrics (success/failure/regression/time/tokens/cost) | **Recorded locally**; cost needs user-supplied token prices | `metrics.ts` |
| Monorepo support | **Partial**: `backend|server|api|apps/*` + `frontend|client|web|apps/*` by name; npm workspaces not parsed | — |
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

* `commandRunner.runCommand` (used for provider CLIs) still takes a command *string* and runs it in the VS Code terminal. Inputs to it are now validated or static, but the terminal echoes the command line; the Render deployer still passes env values as `--env-var` arguments (visible in the terminal and process list). Moving Render to its REST API with the key in Secret Storage is on the roadmap.
* Installed packages' install scripts run with your privileges (standard npm behaviour; mitigated only by the registry-existence + traceability checks).
* Redaction is pattern + known-value based; a secret that is neither in `.env` nor shaped like a known token can reach the model if it appears in a source file. Use a self-hosted endpoint (`aiDeploy.openAiBaseUrl`) for code that must not leave your infrastructure.
* `node_modules` changes are not rolled back (additive; package.json/lockfile are).

## 4. Technical weaknesses (honest list)

1. No provider has been run end-to-end against a real account; CLI flags in `renderDeployer`/`flyDeployer`/`railwayEnvHelper` are unverified against current CLI versions.
2. AI repair has been verified with a scripted model only. Repair accuracy on real LLM output is **unmeasured**; the metrics store exists so it can be.
3. Runtime failures are only observed through cloud logs or the build; there is no local "start the server and probe it" smoke step, so port/runtime repairs are verified by build + static check, not by running the app.
4. Context retrieval is import-graph based for JS/TS; no symbol-level retrieval, no non-Node runtimes.
5. Legacy `deploymentInsight` regexes remain for provider-level hints (Railway-centric wording).
6. Single workspace folder; npm/pnpm/yarn workspace packages not resolved as services.
7. The legacy deployers are still shell-string based (see above).

## 5. Roadmap (priority order)

1. **Real-account verification** of Render and Vercel with disposable repos (needs your credentials/authorization) → only then flip `status` to `verified` in `providers/catalog.ts` with a date.
2. **Live-model evaluation harness**: a corpus of broken fixture repos (Vite, Next, Express, Nest, Prisma, monorepo) run against a real model, reporting repair/regression rate and cost per repair. Replace scripted-model confidence with measurements.
3. **Runtime smoke verification**: start the built app on a free port with sanitized env, probe it, kill it — verify port/start/runtime repairs for real.
4. **Render REST API deployer** (key in Secret Storage; no secrets on command lines), then a proper `DeployProvider` interface (`verifyAuth`, `configure`, `deploy`, `status`, `url`) replacing the CLI wrappers.
5. **Workspace/monorepo resolution** (npm/pnpm/yarn workspaces, turbo/nx) and per-service provider config persisted in `.ai-deploy/config.json`.
6. **Additional providers** (Netlify, Cloudflare Pages, Cloud Run) — each only after (1)-style verification.
7. Symbol-level retrieval; Python/Go runtimes.

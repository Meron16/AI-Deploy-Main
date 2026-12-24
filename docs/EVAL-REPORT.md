# Repair evaluation report

Generated 2026-12-22 on Node v22.13.0 by `npm run eval` (src/eval/runner.ts). Fixtures: `eval/fixtures`.

Outcomes are judged **independently** of the engine's own claim: `tsc` is re-run, the app is started on a free port, or the required refusal is checked. **regressed** = a protected file was modified, the error count went up, or the engine claimed success while independent verification failed.

Fixtures are layout-faithful but dependency-light (type-checked with the repo's own `tsc`; frameworks are declared, not installed). They measure the repair loop, not every framework's build quirks.

## Baseline: no model

Model: `none (deterministic repairs only)`

| Category | Cases | Fixed | Regressed | Avg s | Tokens | Cost |
|---|---|---|---|---|---|---|
| backend | 2 | 0/2 | 0 | 2.0 | 0 | n/a |
| config | 3 | 3/3 | 0 | 2.1 | 0 | n/a |
| database | 1 | 0/1 | 0 | 4.6 | 0 | n/a |
| frontend | 2 | 0/2 | 0 | 2.2 | 0 | n/a |
| monorepo | 1 | 0/1 | 0 | 8.7 | 0 | n/a |

| Case | Outcome | Source | Engine | Seconds | Tokens in/out | Detail |
|---|---|---|---|---|---|---|
| bad-start-script | **fixed** | deterministic | repaired | 2.6 | 0/0 | runtime smoke: listening — Answered HTTP 200 on injected PORT 56026. |
| express-api | **not-fixed** | none | blocked | 1.7 | 0/0 | independent tsc: 1 error(s) remain |
| missing-env | **fixed** | none | blocked | 0.9 | 0/0 | correctly refused and named JWT_SECRET |
| monorepo-workspace | **not-fixed** | none | blocked | 8.7 | 0/0 | independent tsc: 1 error(s) remain |
| nest-dto | **not-fixed** | none | blocked | 2.2 | 0/0 | independent tsc: 1 error(s) remain |
| next-app | **not-fixed** | none | blocked | 2.2 | 0/0 | independent tsc: 1 error(s) remain |
| prisma-client | **not-fixed** | deterministic | blocked | 4.6 | 0/0 | prisma generate is not wired in |
| vite-react | **not-fixed** | none | blocked | 2.3 | 0/0 | independent tsc: 1 error(s) remain |
| wrong-port | **fixed** | deterministic | repaired | 2.7 | 0/0 | runtime smoke: listening — Answered HTTP 200 on injected PORT 56039. |

## Live-model run: NOT MEASURED

No live model was run for this report. The OpenAI key has no credits, no Ollama install or free-tier key was available on the machine that produced it, and free-tier limits were not verified (they must be confirmed from the provider's current docs before relying on them). To produce the live numbers:

```
# example: local Ollama (ollama pull qwen2.5-coder:7b)
$env:AI_DEPLOY_EVAL_BASE_URL = "http://127.0.0.1:11434/v1"
$env:AI_DEPLOY_EVAL_MODEL    = "qwen2.5-coder:7b"
$env:AI_DEPLOY_EVAL_API_KEY  = "local"
npm run eval            # rewrites this file with a second "Live model" section
```

Until then, the repair rate for source-level breaks (backend, frontend, monorepo categories) is **unknown**; the baseline above only shows that without a model those cases are correctly *not* "fixed" by guesswork and none regressed.

## What the baseline shows

* **config (3/3)** — wrong port, bad start script and missing env are handled without a model. `wrong-port` and `bad-start-script` are verified by actually starting the app on a free port (runtime smoke), not by a static check. `missing-env` is correctly refused: the engine stops and names `JWT_SECRET` instead of inventing a value.
* **backend / frontend / monorepo (0/5)** — type errors and bad imports need source edits; with no model the engine reports `blocked` and leaves the tree untouched (0 regressions). These are the cases the live run must measure.
* **database (0/1)** — a fixture limitation worth knowing about, not a model failure: the engine plans the correct edit (`postinstall: prisma generate`) but cannot verify it because the `prisma` CLI is not installed in the fixture, so it rolls the change back. A real project has run `npm install` first. Tuning candidate once a live run exists: when `prisma` is declared but not installed, install before verifying.
* `monorepo-workspace` time is network-dependent: the engine runs a real `npm install` over the workspace (first run 71 s, cached re-run 9 s).

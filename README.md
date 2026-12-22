# AI Deploy

Deploy backend, frontend and fullstack Node projects from VS Code — with an engineer that **fixes what breaks**, verifies the fix with your real build, and undoes anything that doesn't work.

## What it does

1. **Understands your project** — framework, package manager, monorepo layout, import graph, env-var usage, routes, Prisma models.
2. **Verifies it builds** with your own build script, *before* anything is sent to a cloud host.
3. **Repairs failures autonomously** — `diagnose → plan → review → checkpoint → modify → verify → accept or roll back`.
4. **Deploys** (backend first, then the frontend wired to the backend URL) and **checks the live URLs actually respond**.

## Commands

| Command | What it does |
|---|---|
| **AI Deploy Project** | Full pipeline above. Cancellable; progress in a notification, details in the *AI Deploy* output channel. |
| **AI Deploy: Validate Project** | Read-only report: structure, env-var problems (by name only), secret exposure, provider recommendation, and a real local build. Changes nothing. |
| **AI Deploy: Set AI API Key** | Stores your model key in VS Code's encrypted Secret Storage. |
| **AI Deploy: Show Repair Metrics** | Local success / failure / regression rates and token usage. |

## How repairs stay safe

* **Two repair sources.** *Deterministic* repairs need no AI: missing dependencies / `@types`, Prisma client generation, peer-dependency conflicts, lockfile drift, missing `start` script, hard-coded ports, wrong output directory. *AI* repairs handle source-level errors (type errors, bad imports…) and are optional.
* **Real verification.** A repair is accepted only if your build passes (and, optionally, your tests don't regress). The AI saying "this fixes it" counts for nothing.
* **Checkpoint + rollback.** Only the files a repair may touch are snapshotted and restored byte-for-byte. Unrelated uncommitted work is never touched, whatever state your git tree is in.
* **A review gate in code, not in the prompt.** Rejected automatically: `@ts-ignore`/`eslint-disable`, skipped or edited tests, weakened `tsconfig` strictness, disabled TLS verification, removed security middleware, removed dependencies, `|| true`, edits to `.env`/lockfiles, whole-file rewrites, mass deletions, paths outside the project.
* **Bounded and non-repeating.** A plan that already failed is never run again; the model is told what failed and why.
* **Genuine blockers stop the run** rather than being worked around: missing credentials, unreachable database, billing, destructive migrations, missing env values. AI Deploy never invents a credential, creates paid resources, or runs a migration.
* **Approval** is requested for security-sensitive changes (auth/guard/jwt/crypto code).

## Privacy and security

* Repository content is treated as **data**, never as instructions (prompt-injection hardened; instruction-like text is flagged and the model's output is schema-validated — it can only emit a closed set of edits and two command kinds).
* `.env`, keys and certificates are **never sent** to a model. Everything that is sent or logged passes through a redactor (your `.env` values, connection strings, JWTs, API keys, private keys).
* Subprocesses use argument arrays — never shell strings built from logs, LLM output or repo content. Env secrets go to hosts over **stdin**, not command lines.
* Backend secrets are **not** pushed to the frontend host; only client-prefixed variables (`VITE_`, `NEXT_PUBLIC_`, …) are.
* Packages are installed only if a current error names them *and* they exist on the npm registry.
* No Docker. Nothing in this extension builds or requires containers.

## Providers

| Provider | Use | Status |
|---|---|---|
| Render | backend (free web service, builds from your git remote) | experimental |
| Railway | backend (needs plan) | experimental |
| Fly.io | backend (needs card) | experimental |
| Vercel | frontend | experimental |
| Cloudflare quick tunnel | demo only, exposes **your machine**; off unless you enable `aiDeploy.allowTunnelFallback` | local-only |

**"Experimental" is deliberate:** the integrations are covered by mocked tests, but none has yet been exercised against a real account in this repository's test suite. Providers are recommended from your project's needs (WebSockets, workers, disk, database, git remote, existing config) and an incompatible or paid choice is never made silently.

## Requirements

```powershell
npm i -g vercel          # frontend
winget install Render.CLI # backend (or railway / flyctl)
render login ; vercel login
```
Render builds from git, so push your project to GitHub first. Your `.env` must already hold values such as `DATABASE_URL`; AI Deploy copies them to the host and never prints them.

## Development

```powershell
npm install
npm test        # build + 60+ tests (real tsc / real npm where possible; mocks are labelled)
```
Press **F5** to launch the extension host. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for design, assessment and roadmap.

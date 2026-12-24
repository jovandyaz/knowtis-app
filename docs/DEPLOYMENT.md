# Knowtis Deployment Guide

How Knowtis is deployed to production: Railway (API + MCP) and Vercel (notes frontend + backoffice).

## Architecture

```
┌─────────────────┐ ┌─────────────────┐     ┌──────────────────────────────────┐
│     Vercel      │ │     Vercel      │     │             Railway              │
│  Notes frontend │ │   Backoffice    │────▶│  API (NestJS) + MCP (Hono)       │
│  knowtis.app    │ │ backoffice.     │     │  HTTP /api/v1                    │
│                 │ │  knowtis.app    │     │  WS   /collaboration (Hocuspocus)│
└────────┬────────┘ └─────────────────┘     │  WS   /ai, /agent (Socket.io)    │
         └──────────────────────▶───────────┴────────────────┬─────────────────┘
                                                             │
                                                ┌────────────┴────────────┐
                                                │ PostgreSQL     Redis    │
                                                │ (Railway)      (Railway)│
                                                └─────────────────────────┘
```

---

## How Deployments Work

### Backend (Railway) — CI-driven

Deployments are triggered by the **CI pipeline**, not by Railway's GitHub integration.

```
Push to main → CI: skills:check, lint, typecheck, drift check, apply migrations, test, build → deploy → wait for SUCCESS
```

The CI pipeline (`.github/workflows/ci.yml`) runs all checks first. Only after everything passes, the `deploy` job runs `.github/scripts/railway-deploy.sh` in the Railway CLI container.

That script starts the deploy detached and then polls until the deployment reaches a terminal status. `SUCCESS` passes; `SKIPPED` fails (the new deployment did not become live; see the `watchPatterns` note under [.railway/railway.ts](#railwayrailwayts)). `FAILED`, `CRASHED`, `REMOVED`, a listing that never contains the deployment, or a 25-minute timeout fail the job. Agent automation must not trust an attached, non-TTY, `--ci`, or detached CLI return as terminal evidence: use `railway up --detach --json`, capture the exact deployment ID, and poll it to `SUCCESS`. `.github/workflows/deploy-gate.yml` runs `.github/scripts/railway-deploy.test.sh` on any change under `.github/scripts/` or to `deploy-gate.yml` itself, which is where Renovate bumps the Railway CLI image digest.

**Config files:**

| File                                   | Purpose                                                                                                                                                                                                                                                    |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.railway/railway.ts`                  | Railway service config for `knowtis_app` and `knowtis-mcp`: Dockerfile builds, start commands, healthchecks, pre-deploy migrations, restart policy, 10 s draining; `NODE_ENV`, `PORT` and `MCP_ALLOWED_HOSTS` declared, every other variable `preserve()`d |
| `vercel.json`                          | Notes frontend: build, SPA rewrite, PostHog `/t/*` proxy, security headers and CSP ([rollout](#security-headers-and-the-csp-rollout))                                                                                                                      |
| `apps/backoffice/vercel.json`          | Backoffice: build, SPA rewrite, security headers                                                                                                                                                                                                           |
| `apps/artifact-sandbox/vercel.json`    | Artifact sandbox (`knowtis-usercontent`): build, the shim and the two child-page CSPs with their `frame-ancestors`, `no-store` on the three pages; deployed by CI (`deploy-artifact-sandbox`)                                                              |
| `.github/workflows/ci.yml`             | CI pipeline with the five deploy jobs                                                                                                                                                                                                                      |
| `.github/workflows/railway-config.yml` | Plans `.railway/railway.ts` on PRs touching `.railway/**`, applies the pinned plan on merge                                                                                                                                                                |
| `.github/workflows/deploy-gate.yml`    | Tests the Railway deploy gate script whenever it changes                                                                                                                                                                                                   |
| `.github/workflows/nightly-eval.yml`   | Weekly AI eval run of the reference and the served models (no deploy)                                                                                                                                                                                      |
| `.github/workflows/storybook.yml`      | Publishes the design system Storybook to GitHub Pages when its inputs change on `main`                                                                                                                                                                     |
| `.github/workflows/model-gate.yml`     | Daily eval gate that activates or fails pending platform model candidates (no deploy)                                                                                                                                                                      |
| `.github/workflows/pr-eval.yml`        | One trial of the injection guard eval on same-repo PRs touching the agent (no deploy, no merge block)                                                                                                                                                      |

**Required GitHub secrets/variables:**

| Name                            | Type     | Purpose                                                                                                                                                                               |
| ------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RAILWAY_TOKEN`                 | Secret   | Project token for Railway CLI (API + MCP deploys)                                                                                                                                     |
| `RAILWAY_SERVICE_ID`            | Variable | API service ID for `railway up`                                                                                                                                                       |
| `RAILWAY_MCP_SERVICE_ID`        | Variable | MCP service ID; `deploy-mcp` is skipped when unset                                                                                                                                    |
| `VERCEL_TOKEN`                  | Secret   | Vercel CLI auth for the three Vercel deploy jobs                                                                                                                                      |
| `VERCEL_ORG_ID`                 | Secret   | Vercel org/team ID                                                                                                                                                                    |
| `VERCEL_PROJECT_ID`             | Secret   | Vercel project ID (notes frontend)                                                                                                                                                    |
| `VERCEL_PROJECT_ID_BACKOFFICE`  | Secret   | Vercel project ID (`knowtis-backoffice`)                                                                                                                                              |
| `VERCEL_PROJECT_ID_USERCONTENT` | Secret   | Vercel project ID (`knowtis-usercontent`, the artifact sandbox)                                                                                                                       |
| `ANTHROPIC_API_KEY`             | Secret   | AI evals (`nightly-eval.yml`, `model-gate.yml`, `pr-eval.yml`): the rubric judge; funded account required                                                                             |
| `OPENROUTER_API_KEY`            | Secret   | AI evals of `openrouter:*` models, every gate candidate included                                                                                                                      |
| `KNOWTIS_API_URL`               | Secret   | API origin, no trailing slash and no `/api/v1`, for the model gate and the weekly evals' served models                                                                                |
| `MODEL_GATE_TOKEN`              | Secret   | Same value as the API's `MODEL_GATE_TOKEN`; without it and `KNOWTIS_API_URL` the gate gates nothing and the weekly evals fall back to the `AI_EVAL_*_MODEL` variables, then the seeds |
| `VOYAGE_API_KEY`                | Secret   | Optional — lights up the retrieval/memory eval suites                                                                                                                                 |
| `TAVILY_API_KEY`                | Secret   | Optional — lights up the web-search eval suite                                                                                                                                        |

> A third deploy job, `deploy-mcp`, ships the MCP server to Railway through the same gated script on `push` to `main` when the `mcp` app is affected and `RAILWAY_MCP_SERVICE_ID` is set. Before deploying it asserts OAuth env parity between the two services (see [OAuth variables](#oauth-variables-api-and-mcp)).

> `nightly-eval.yml` runs 3 trials per case on its behavior legs and 10 on its security legs (so a case is judged on its pass rate rather than one stochastic trial), sets `AI_EVAL_OUTPUT_DIR` to a workspace directory, and uploads it as one `eval-results-<leg>` artifact per leg with a 90-day retention — those artifacts are the only historical record of eval runs. `model-gate.yml` uploads `gate-results-<selectorKey>` the same way. See [AI.md → Weekly CI run](AI.md#weekly-ci-run) and [Model gate](AI.md#model-gate).

### Frontend (Vercel) — CI-driven

Like the API, the frontend is deployed by the **CI pipeline**, not by Vercel's GitHub integration. `vercel.json` sets `"git": { "deploymentEnabled": false }`, so pushes never trigger a Vercel build directly.

```
Push to main → CI (same checks as above) → vercel pull/build/deploy --prebuilt --prod
```

The `deploy-frontend` job (`.github/workflows/ci.yml`) runs only on `push` to `main` and only when the `notes` app is affected (`needs.ci.outputs.notes_affected`). It installs the Vercel CLI and runs `vercel pull` → `vercel build --prod` → `vercel deploy --prebuilt --prod`.

Config: `vercel.json` at repo root. Besides the SPA fallback it rewrites `/t/static/*` and `/t/*` to PostHog's US ingestion hosts, which is why the frontend's PostHog `api_host` defaults to `/t`. Both rewrites carry a `has` condition on the `Sec-Fetch-Dest` request header (`empty` or `script` on both, because posthog-js sends events with fetch, XHR and sendBeacon (`empty`) and loads its remote config and bundles as scripts), so an image load or a CSS `url()` pointed at `/t/…` falls through to the SPA rewrite instead of reaching PostHog ingestion; `apps/notes/src/security-headers.test.ts` requires this of every off-origin rewrite. Chromium, Firefox and WebKit all send `Sec-Fetch-Dest: image` for Mermaid's draw-time image and CSS `url()` fetches, including `filter`, `clip-path`, `mask` and `marker` references. Browsers that don't send `Sec-Fetch-Dest` (Safari < 16.4, Firefox < 90, Chrome < 80) get no analytics through `/t` by design: the allowlist fails closed.

#### Security headers and the CSP rollout

`vercel.json` sends one header set on every route. `apps/notes/src/security-headers.test.ts` pins every header and every CSP directive:

- `Content-Security-Policy`: enforced, with two directives. `img-src` holds the same sources as the report-only `img-src`. `upgrade-insecure-requests` lives here because browsers ignore it in a report-only policy. The header carries no report directive: an image its `img-src` blocks also violates the report-only policy's identical `img-src`, which reports it.
- `Content-Security-Policy-Report-Only`: the full policy. `img-src` allows only the app, `data:`, `blob:` and the blob store host (`STORED_IMAGE_HOST`); `connect-src` allows only the app and `api.knowtis.app` (`https` and `wss`).
- `Reporting-Endpoints: csp="https://api.knowtis.app/api/v1/csp-reports"`, the endpoint group the policy's `report-to csp` names.
- `Referrer-Policy`, `X-Content-Type-Options: nosniff`, `Permissions-Policy`, and `X-Frame-Options: SAMEORIGIN`, which is already enforced so framing is refused before the CSP's `frame-ancestors` is.

`apps/backoffice/vercel.json` sends the same set, pinned by `apps/backoffice/src/security-headers.test.ts`, with four differences: `connect-src` is the app and `https://api.knowtis.app` only (the backoffice opens no websocket), `img-src` drops `blob:`, `Permissions-Policy` denies the microphone too, and framing is refused outright (`X-Frame-Options: DENY`, `frame-ancestors 'none'`). Its `index.html` must carry no `<base>`, which `base-uri 'none'` would report on every load. Its reports reach the API through the backoffice origin, so production `BACKOFFICE_URL` must match `https://backoffice.knowtis.app` exactly, for the same reason as `FRONTEND_URL` below. Both apps make zod jitless in `src/lib/zod-config.ts`, imported by `main.tsx` before any app or workspace module (`src/zod-config-order.test.ts`); otherwise zod probes `new Function` on its first object parse, which `script-src 'self'` reports and, once enforced, blocks.

The CSP rolls out in two steps:

1. **Report-only, with `img-src` and `upgrade-insecure-requests` enforced (current).** Browsers block images from outside `img-src`, which stops the mermaid statements that fetch an image while drawing ([AI.md](AI.md)); they block nothing else, and report every violation to the API's `POST /api/v1/csp-reports` (no auth, 64 KB body limit, 30 requests per minute per client IP). The API logs each distinct violation once per request as a WARN `security.csp.violation` with `effectiveDirective`, `blockedSource`, `documentPath`, `disposition` and `count`. `blockedSource` keeps only the scheme, the last two host labels (deeper ones become `*.`) and the port, because the path, the query and the subdomain labels of a blocked URL can all carry exfiltrated data; `documentPath` replaces ids and share tokens with `:param`. Past 20 distinct violations in one request, a single `security.csp.violations_truncated` line counts the rest. Nothing is stored; filter them in Railway's log explorer with `@event:security.csp.violation`.
2. **Enforce the rest.** After 7 days of production reports with no unexpected `security.csp.violation`, move `upgrade-insecure-requests` into the full policy, delete the enforced two-directive header and rename `Content-Security-Policy-Report-Only` to `Content-Security-Policy` in `vercel.json` and in the header test, and the same in `apps/backoffice/vercel.json` and its test once its own 7 days are clean. Keep `report-uri`/`report-to` so violations keep arriving. From then on the PostHog Toolbar no longer works: it would need `https://us.posthog.com` in `connect-src`, `font-src` and `style-src`, and its images already fail because `img-src` stays pinned to the blob store.

How reports reach the API:

- **Chrome and Edge** use the Reporting API (`report-to`). They post `application/reports+json` from the page's origin in CORS mode, so the API has to answer a preflight, which it does only for origins in its CORS allowlist. **Production `FRONTEND_URL` must be exactly `https://knowtis.app`.** From any other origin (a preview deployment, a `www.` host) Chrome drops its reports without an error anywhere.
- **Firefox and Safari** use `report-uri`: a no-cors `application/csp-report` post that needs no preflight. The CSP spec makes a browser ignore `report-uri` when it supports `report-to`, so the policy carries both.

After a deploy that changes the headers, open the app in Chrome and in Firefox, run `new Image().src = 'https://example.com/csp-check.png'` in the console, and confirm a `security.csp.violation` line with `blockedSource` `https://example.com` arrives from each. Chrome queues its reports and sends them in batches, so its line can take about a minute.

A browser revalidating `index.html` gets a `304` from Vercel that carries none of these headers, and keeps the ones stored with its cached copy. New headers therefore reach a returning visitor only when `index.html` itself changes. The build stamps `GITHUB_SHA` into the bundle (`VITE_APP_VERSION`), so every frontend deploy changes the bundle's file name and with it `index.html`; a local build without `GITHUB_SHA` does not. The backoffice, whose bundle does not read the version, stamps it into `index.html` itself as `<meta name="release">` (`apps/backoffice/vite.config.ts`). Each deploy job fails if its build lacks the stamp.

#### Pasted images

`img-src` blocks an image hot-linked from another site, so the editor copies what a user pastes into the blob store instead. After a paste, a drop or a Markdown paste, the pasting client sends each foreign `http(s)` image to `POST /api/v1/notes/:id/images/import` ([SSRF controls](PERMISSIONS.md#importing-an-image-from-a-url)) and each pasted `data:` image to the upload endpoint, then swaps the image's `src` for the `STORED_IMAGE_HOST` URL. An image the API cannot copy (unreachable, over 10 MB, not PNG, JPEG, GIF or WebP) stays in the note as a link to its original URL, and the user gets one toast per paste. An editor who reaches the note only through its share link cannot store images (both endpoints answer 403), so their editor copies nothing: a foreign image they paste stays as the "Image unavailable" placeholder, a pasted `data:` image is dropped, and no toast appears. Both endpoints need `VERCEL_BLOB_READ_WRITE_TOKEN`. After a deploy that touches this path, paste an image from Wikipedia into a note and confirm its `src` moves to `STORED_IMAGE_HOST`.

### Backoffice (Vercel) — CI-driven

The admin backoffice deploys the same way through the `deploy-backoffice` job, gated on the `backoffice` app being affected. It targets a **separate Vercel project** (`knowtis-backoffice`, secret `VERCEL_PROJECT_ID_BACKOFFICE`) and passes `--local-config apps/backoffice/vercel.json` to both `vercel build` and `vercel deploy`.

- **Domain:** `backoffice.knowtis.app` — DNS is a manual CNAME at the registrar (Porkbun).
- **API CORS and cookies:** the API requires `BACKOFFICE_URL` in production (`env.config.ts` refuses to boot without it), alongside `FRONTEND_URL`.
- **Sessions:** each frontend gets its own refresh cookie (`rid` vs `rid_bo`) — the backoffice never shares the notes app's session.

### Artifact sandbox (Vercel) — CI-driven

`apps/artifact-sandbox` holds the static pages (the shim and the two child pages it frames) that render model-generated HTML artifacts on a site of their own ([ADR 0004](adr/0004-render-model-html-on-a-separate-origin.md)). Production is the Vercel project `knowtis-usercontent` (team `startrupers`, secret `VERCEL_PROJECT_ID_USERCONTENT`) at `https://knowtis-usercontent.vercel.app`. `vercel.app` is on the Public Suffix List, so that host is a separate site from `knowtis.app` and the refresh cookie never reaches it. The origin is configuration (`VITE_ARTIFACT_SANDBOX_ORIGIN` on the notes project), so moving to an own domain later is a variable and `frame-src` change.

The `deploy-artifact-sandbox` job ships it on every push to `main` that affects the `artifact-sandbox` Nx project: its own files or any dependency in the Nx graph, such as `packages/shared/types`. It builds with `--local-config apps/artifact-sandbox/vercel.json`, publishes the prebuilt output to production, then fails unless `v1/frame.html`, `v1/child.html` and `v1/scriptless.html` each answer `200` with exactly one `Content-Security-Policy` with `Cache-Control: no-store` and whose `frame-ancestors` admits both `https://knowtis.app` and `capacitor://localhost`. The check runs after the production deploy, so a failure flags a bad build but leaves it live: roll back from the Vercel dashboard or ship a fix. The job names the origin in `SANDBOX_ORIGIN`, a third place to change, with the notes variable and the root `vercel.json`, if the URL ever moves. The project has no Git connection (`git.deploymentEnabled: false`), so CI is its only writer. A breaking protocol change ships as a new `/v2/` path beside `/v1/` in the same change, and `/v1/` never changes incompatibly, since an app build that is still live or cached keeps speaking it.

- **Variables:** `VITE_ARTIFACT_PARENT_ORIGINS=https://knowtis.app,capacitor://localhost` for production on `knowtis-usercontent` (the web app and the Capacitor iOS app); `vercel build` fails without it. `VITE_ARTIFACT_SANDBOX_ORIGIN=https://knowtis-usercontent.vercel.app` for production on the notes project.
- **After changing the parent origins:** run the README's console snippet on `https://knowtis.app`; it must print `ready`. The root `vercel.json` report-only `frame-src` names `https://knowtis-usercontent.vercel.app`; if the URL ever changes, change it there and in `apps/notes/src/security-headers.test.ts`.
- **By hand** (a rollback, or CI unavailable): the steps in [`apps/artifact-sandbox/README.md`](../apps/artifact-sandbox/README.md#deploying).

---

## Railway Configuration

### .railway/railway.ts

[`.railway/railway.ts`](../.railway/railway.ts) is Railway Infrastructure as Code for the whole production environment: both services (`knowtis_app`, `knowtis-mcp`), their Dockerfile builds (see [Images](#images)), start commands, `/api/v1/health/ping` and `/health` healthchecks, restart on failure with 3 retries (`restartPolicyMaxRetries`; the `ON_FAILURE` type is Railway's default and is left implicit because `railway config plan` normalizes defaults to null), a 10 s draining time between Railway's `SIGTERM` and `SIGKILL` (`drainingSeconds`; the default is 0 s, which would kill the API before its shutdown hooks flush pending document stores, product analytics, and traces, and the MCP before it drains in-flight requests), and the API's pre-deploy migration command. The non-secret runtime variables (`NODE_ENV`, `PORT`, and `MCP_ALLOWED_HOSTS` on the MCP) are declared in the file; every other variable, secrets included, is `preserve()`: its value lives only in Railway and the file merely references it. Read the file rather than a copy here.

The file is applied by `railway config apply`, not read at deploy time, and Railway redeploys a service whose settings the apply changed. That redeploy rebuilds the service's most recent deployment snapshot — the code of the last `railway up`, not the merge commit — so a setting that needs a file the same change introduces (a new `dockerfilePath`, a new pre-deploy script) must merge after a deploy that already shipped that file. The reverse holds for rollbacks: a dashboard rollback restores a deployment's image and variables but not service settings, so rolling back across a builder change leaves the new builder and pre-deploy command in place. Undo such a change by reverting the `.railway/railway.ts` commit instead, and let the apply restore the old settings. `.github/workflows/railway-config.yml` plans every PR that touches `.railway/**` (the plan is posted as a PR comment together with the pinned tree, etag and change-set hash) and applies exactly that plan on merge; if the environment or `.railway/` moved in between, the apply fails and the PR needs a fresh plan. Destructive changes (a resource or variable removed from the file) are refused by the workflow; an intended deletion is applied locally after review with `railway config apply --confirm-destructive`. Locally: `railway config plan` previews, `railway config apply` applies. Config changes therefore flow through this workflow while code changes flow through `railway-deploy.sh`; the file is deliberately not an Nx input of any project. `railway.toml` config-as-code was retired in favour of this file (Railway stops reading it on 2026-12-01).

Do not reach for `railway config migrate` to re-import: its dry run mapped the root toml to a service named after the repository directory and downgraded `preDeployCommand`, `builder` and the restart settings to comments. `railway config pull --force` plus a hand-port is the path that was used.

The API declares no `watchPatterns`: CI already gates `railway up` on Nx affected, and patterns made Railway record `SKIPPED` for snapshots CI had approved (for example a change confined to `packages/`). `.github/scripts/railway-deploy.sh` treats `SKIPPED` as a failure for the same reason.

### Images

Both services build from multi-stage Dockerfiles, [`apps/api/Dockerfile`](../apps/api/Dockerfile) and [`apps/mcp/Dockerfile`](../apps/mcp/Dockerfile), on `node:24-slim` pinned by digest (Renovate refreshes the digest; the Node major moves by hand like everywhere else). The build stage installs the whole workspace with the committed lockfile and runs the same Nx build targets as CI, except that the API build runs with `NODE_ENV=production` (CI leaves it unset); the runtime stage keeps only what the process loads, running as the image's non-root `node` user.

Each image ships its `dist/apps/<app>` output plus a production install of exactly the packages the built bundles `require` or `import`: [`tools/prune-runtime-deps.mjs`](../tools/prune-runtime-deps.mjs) reads them from the output with esbuild, fails the build on any `require` or `import` it cannot resolve to a package name, and writes a `package.json` and a lockfile pruned from the root one, so versions match CI. The graph-derived `package.json` from the API's `generatePackageJson` is not enough: it misses externals that bundled third-party code pulls in (`prettier` from `@react-email/render`). The API image also carries `apps/api/drizzle/` and `apps/api/src/database/migrate.cjs`, the migrator bundled by esbuild into one file so the pre-deploy command needs no toolchain.

`railway up` uploads the working tree minus `.gitignore`/`.railwayignore` entries, `.git` and `node_modules`; the root `.dockerignore` then trims what the build context copies. The root `.railwayignore` leaves out `apps/notes-mobile/ios/`: Capacitor commits `CapApp-SPM/symlinks/capacitor-ios` pointing into `node_modules`, the deploy job never installs dependencies, and the upload's walk follows links and fails on one that dangles. The API deploy job writes the commit into `REVISION` at the repo root before `railway up`, and the image carries it as the release the API stamps on analytics and logs at boot (`@event:api.started`). Keep `REVISION` out of all three ignore files: once ignored, the image silently falls back to an empty file and reports `release: null`.

### Database Migrations (pre-deploy)

`preDeployCommand` runs Drizzle migrations in Railway's release phase — same `DATABASE_URL` and network as the app, before any new instance serves traffic. A non-zero exit **aborts the deploy**, so new code never runs against an un-migrated schema. `migrate.ts` takes a Postgres advisory lock, making it safe under concurrent deploys. This is the only **production** migrator; CI applies the same committed migrations only to its disposable test database. See [MIGRATIONS.md](MIGRATIONS.md).

### Environment Variables

`apps/api/.env.example` is the source of truth for names and comments. The ones that matter for a production deploy:

| Variable                       | Required                     | Description                                                                                                                                                                                                                                                     |
| ------------------------------ | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                 | Yes                          | PostgreSQL connection string                                                                                                                                                                                                                                    |
| `REDIS_URL`                    | Yes in production            | Redis for AI rate limiting/cache, agent HITL proposals, and Hocuspocus multi-instance sync. The schema default is `redis://localhost:6379`, so production must set it                                                                                           |
| `JWT_SECRET`                   | Yes                          | Access token signing key (min 32 chars); must differ from `JWT_REFRESH_SECRET`; placeholder-looking values are rejected in production                                                                                                                           |
| `JWT_REFRESH_SECRET`           | Yes                          | Refresh token signing key (min 32 chars); changing it ends every session, and an access token already issued lasts until it expires unless `JWT_SECRET` changes too                                                                                             |
| `TOKEN_HASH_KEY`               | Yes                          | HMAC key for every stored token hash and BYOK key fingerprint. 32 bytes, base64. See [TOKEN_HASH_KEY](#token_hash_key)                                                                                                                                          |
| `BCRYPT_ROUNDS`                | No (default `12`)            | bcrypt cost factor, 10–15                                                                                                                                                                                                                                       |
| `RATE_LIMITING_ENABLED`        | No (default `true`)          | `false` skips every `@nestjs/throttler` route budget; the `/oauth` tiers and AI budgets are separate. Refused in production, meant for disposable test environments                                                                                             |
| `JWT_EXPIRES_IN`               | No (default `15m`)           | Access token TTL                                                                                                                                                                                                                                                |
| `JWT_REFRESH_EXPIRES_IN`       | No (default `7d`)            | Refresh token TTL                                                                                                                                                                                                                                               |
| `FRONTEND_URL`                 | Yes                          | Notes frontend origin for CORS; Chrome's CSP reports arrive only from this exact origin (see [CSP rollout](#security-headers-and-the-csp-rollout))                                                                                                              |
| `BACKOFFICE_URL`               | Yes in production            | Backoffice origin for CORS and its own refresh cookie; `env.config.ts` fails validation without it when `NODE_ENV=production`                                                                                                                                   |
| `EMAIL_PROVIDER`               | No (default `console`)       | `resend` in production                                                                                                                                                                                                                                          |
| `RESEND_API_KEY`               | When `EMAIL_PROVIDER=resend` | Resend API key                                                                                                                                                                                                                                                  |
| `EMAIL_FROM`                   | No                           | Sender address                                                                                                                                                                                                                                                  |
| `VERCEL_BLOB_READ_WRITE_TOKEN` | For image uploads            | Token of the Blob store whose host is `STORED_IMAGE_HOST` (`iy4r311mpkfdcnup`, `@knowtis/shared-util`); a token for any other store makes every upload fail                                                                                                     |
| `IMAGE_IMPORT_ALLOWED_IPS`     | Never set in production      | Comma-separated IPs/CIDRs an image import from a URL may reach although they are private or loopback, so a local or E2E harness can import from `127.0.0.1`. The API refuses to boot with it set when `NODE_ENV=production`                                     |
| `MODEL_GATE_TOKEN`             | For the model gate           | Bearer token of the `/api/v1/internal/model-gate/*` routes, at least 32 characters; the API refuses a shorter one at boot. Unset, the routes answer 404. Set the same value as the `MODEL_GATE_TOKEN` GitHub secret. See [AI.md → Model gate](AI.md#model-gate) |
| `NODE_ENV`                     | No                           | Declared as `production` in `.railway/railway.ts`                                                                                                                                                                                                               |
| `PORT`                         | No                           | Declared as `3333` in `.railway/railway.ts` (also the schema default)                                                                                                                                                                                           |

AI variables (`ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `BYOK_ENCRYPTION_KEY`, budgets, alert webhook, Langfuse, Voyage, Tavily, …) are documented in [AI.md → Environment Variables](AI.md#environment-variables).

#### OAuth variables (API and MCP)

The OAuth 2.1 authorization server for MCP clients is armed by four all-or-nothing variables on the API service — `OAUTH_ISSUER`, `OAUTH_JWKS`, `OAUTH_COOKIE_KEYS`, `MCP_RESOURCE_URL` — and two on the MCP service — `MCP_OAUTH_ISSUER`, `MCP_RESOURCE_URL`. The `deploy-mcp` job reads both services' variables and fails the deploy when `MCP_OAUTH_ISSUER != OAUTH_ISSUER`, when the two `MCP_RESOURCE_URL` values differ, or when any of them has a trailing slash (they are used verbatim as JWT `iss`/`aud`). Setup and local values: [MCP.md](MCP.md).

Use Railway reference variables for internal networking:

```bash
DATABASE_URL=${{Postgres.DATABASE_URL}}
REDIS_URL=${{Redis.REDIS_URL}}
```

#### Generating secrets

```bash
openssl rand -hex 32      # JWT_SECRET, JWT_REFRESH_SECRET, MODEL_GATE_TOKEN (use different values)
openssl rand -base64 32   # TOKEN_HASH_KEY, BYOK_ENCRYPTION_KEY — must decode to exactly 32 bytes
```

#### TOKEN_HASH_KEY

`AuthModule` reads `TOKEN_HASH_KEY` with `getOrThrow` while it is being constructed, so a missing or malformed key fails NestJS dependency injection at boot — in every environment, not only production. Set it before the next deploy.

**The first deploy that sets it is a global forced logout**, not only a later rotation. Every stored hash — `sessions.refreshTokenHash`, password-reset tokens, email-verification link tokens and codes — was written under a different scheme, so none of them match once the key is in play: every user is signed out and every outstanding reset and verification link stops working. Rotating the key later does exactly the same thing, and also changes every BYOK key fingerprint, so each stored model listing reads as describing an older key until the daily re-list rewrites it (see [Listing refresh](AI.md#listing-refresh)). Plan it like a session wipe: ship it in a low-traffic window and expect a login spike plus "my reset link is broken" reports.

### Health Endpoints

`apps/api/src/modules/health/health.controller.ts`:

| Endpoint               | Purpose                                                                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/v1/health/ping`  | Liveness (`{ status: 'ok', timestamp }`); Railway healthcheck                                                                         |
| `/api/v1/health/ready` | Readiness: database connectivity only; 503 when unreachable                                                                           |
| `/api/v1/health`       | `database` + `memory_rss` (RSS vs 90% of `process.constrainedMemory()`, `container-memory-limit.ts`); 503 body is the Terminus result |

---

## Vercel Configuration

Set in Vercel Dashboard → Settings → Environment Variables (names from `apps/notes/.env.example`):

```bash
VITE_API_URL=https://<api-domain>/api/v1
VITE_WS_URL=https://<api-domain>          # frontend appends /collaboration
VITE_COLLABORATION_MODE=websocket         # required: any other value keeps the editor local-only
VITE_MCP_URL=https://mcp.knowtis.app/mcp  # shown in Settings > Integrations; defaults to this when unset
VITE_PUBLIC_POSTHOG_KEY=                  # empty disables analytics
VITE_PUBLIC_POSTHOG_HOST=                 # leave empty to use the /t proxy from vercel.json
VITE_ARTIFACT_SANDBOX_ORIGIN=https://knowtis-usercontent.vercel.app  # artifact sandbox; the frame throws without it
```

`isWebSocketEnabled()` (`apps/notes/src/collaboration/useHocuspocusCollaboration.ts`) opens the Hocuspocus connection only for `websocket` or `hybrid`.

The backoffice project needs `VITE_API_URL` only (`apps/backoffice/.env.example`).

---

## Initial Setup (from scratch)

1. Create a Railway project with PostgreSQL (pgvector image) and Redis services
2. Add the API service via `railway up` or link the GitHub repo
3. Configure environment variables (see table above)
4. Generate a public domain: Settings → Networking → Public Networking
5. Set `FRONTEND_URL` and `BACKOFFICE_URL` in Railway to the Vercel URLs
6. Set Vercel's `VITE_API_URL` to the Railway domain + `/api/v1`
7. Set up GitHub secrets/variables for CI deploys: `RAILWAY_TOKEN`, `RAILWAY_SERVICE_ID` (API), `VERCEL_TOKEN`/`VERCEL_ORG_ID`/`VERCEL_PROJECT_ID` (frontend), and optionally `RAILWAY_MCP_SERVICE_ID` (MCP) and `VERCEL_PROJECT_ID_BACKOFFICE` (backoffice) and `VERCEL_PROJECT_ID_USERCONTENT` (artifact sandbox). For the AI evals and the model gate, also `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `KNOWTIS_API_URL` and `MODEL_GATE_TOKEN`, the last matching the API service's variable

---

## Feature Flag

The system has two feature flags, and a missing row reads off: `ai_enabled`, rolled out from the backoffice **AI Config** page's status header, and `html_artifacts`, the kill switch of the copilot's HTML artifact drafts, set with `PUT /api/v1/flags/html_artifacts` (admin only). Every other AI/agent capability is either always on or gated by whether its own env var is configured — `AI_ALERT_WEBHOOK_URL` for the ops alert webhook (agent health, model catalog), `VOYAGE_API_KEY` for hybrid retrieval and long-term memory, `TAVILY_API_KEY` for web search — see [AI.md → Feature flag](AI.md#feature-flag) for the full table.

### Email verification gate

Always enforced — no flag, no rollout to run. A verified non-anonymous account is required for the five sites the gate covers: widening a note's sharing (a brand-new grant, or upgrading an existing viewer to editor — `POST /notes/:id/share` directly, or a copilot share proposal once approved, both reach the same check), an owner widening a note's link exposure (opening it, or letting an open link write), creating MCP API keys, storing BYOK provider keys, and approving an OAuth client's requested scopes (`403 EMAIL_NOT_VERIFIED`, see [PERMISSIONS.md](PERMISSIONS.md#verified-identity-gate)). Narrowing access, revoking it, or re-granting the same level is never gated. `TOKEN_HASH_KEY` must be set on Railway for the verification-code flow itself to work; `VerifyEmailBanner` nudges every unverified account regardless.

---

## Troubleshooting

| Problem                                                        | Check                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Build fails                                                    | Build logs in Railway, verify `pnpm-lock.yaml` committed                                                                                                                                                                                                                                                                                                                                               |
| CORS errors                                                    | `FRONTEND_URL` / `BACKOFFICE_URL` match the Vercel URLs exactly (`https://`, no trailing `/`)                                                                                                                                                                                                                                                                                                          |
| WebSocket not connecting                                       | Frontend `VITE_WS_URL` correct and `VITE_COLLABORATION_MODE=websocket`; `REDIS_URL` set if more than one API instance runs                                                                                                                                                                                                                                                                             |
| Database connection                                            | `DATABASE_URL` uses `${{Postgres.DATABASE_URL}}` syntax                                                                                                                                                                                                                                                                                                                                                |
| Deploy job red before a deployment id is printed               | `railway up` could not start: check the `RAILWAY_TOKEN` secret and `RAILWAY_SERVICE_ID` / `RAILWAY_MCP_SERVICE_ID` variables in GitHub                                                                                                                                                                                                                                                                 |
| Deploy job red on `SKIPPED`                                    | A service in `.railway/railway.ts` declares `watchPatterns`; remove them — CI already gates on Nx affected                                                                                                                                                                                                                                                                                             |
| Deploy job red on `still BUILDING after 1500s`                 | The build outlasted the poller; check the logs URL in the job output — Railway may have finished it. Raise `RAILWAY_DEPLOY_TIMEOUT_SECONDS` (default 1500 in `railway-deploy.sh`) and the jobs' `timeout-minutes` together if builds legitimately take longer                                                                                                                                          |
| API crashes on boot                                            | `TOKEN_HASH_KEY` present and valid; `BACKOFFICE_URL` set when `NODE_ENV=production` (see [TOKEN_HASH_KEY](#token_hash_key))                                                                                                                                                                                                                                                                            |
| API deploy fails health check right after editing `OAUTH_JWKS` | The environment validation error names `OAUTH_JWKS`; the value is set but a member is not EC/P-256/ES256/sig, lacks valid private signing material or a unique `kid`, or is not valid JSON. Fix the variable and redeploy; the previous deployment stays live. The public `jq` check below cannot catch this before deploy because the endpoint reflects only the currently running deployment's keys. |
| OAuth tokens rejected                                          | `deploy-mcp` parity check output: issuer/resource URL drift or trailing slash                                                                                                                                                                                                                                                                                                                          |

---

## Post-deploy Verification

Run after every production deploy that touches health, rate limiting or Railway config; each line names what it proves.

```bash
# The CI run concluded with success (non-zero exit otherwise), and the deploy gate
# polled the deployment to its real terminal status (not an attached CLI return)
gh run view <ci-run-id> --exit-status --json conclusion
job=$(gh run view <ci-run-id> --json jobs -q '.jobs[] | select(.name=="Deploy API to Railway") | .databaseId')
gh api "repos/jovandyaz/knowtis-app/actions/jobs/$job/logs" | grep -F "Deployment" | grep -E "waiting up to [0-9]+s|succeeded\.$"

# Running build: the boot log shows both the migrator and the detected RSS ceiling
# (90% of the container limit); each grep fails on its own if a marker is missing
log=$(railway logs --service knowtis_app -n 400)
grep -Fq "schema up to date" <<<"$log" && grep -F "RSS health ceiling" <<<"$log"

# Full health: 200 with database and memory_rss up; a 503 body names the failing indicator
curl --fail-with-body https://<api-domain>/api/v1/health
curl --fail-with-body https://<mcp-domain>/health

# Anonymous rate limit keys on the edge-set X-Real-IP: the 6th failed login is 429
# and neither spoof opens a new bucket (also 429). Costs your own IP 15 minutes of login.
for i in 1 2 3 4 5 6; do curl -s -o /dev/null -w "%{http_code} " -H 'content-type: application/json' \
  -d '{"email":"probe@example.com","password":"wrong"}' https://<api-domain>/api/v1/auth/login; done
curl -s -o /dev/null -w "%{http_code}\n" -H 'X-Forwarded-For: 203.0.113.7' -H 'content-type: application/json' \
  -d '{"email":"probe@example.com","password":"wrong"}' https://<api-domain>/api/v1/auth/login
curl -s -o /dev/null -w "%{http_code}\n" -H 'X-Real-IP: 203.0.113.8' -H 'content-type: application/json' \
  -d '{"email":"probe@example.com","password":"wrong"}' https://<api-domain>/api/v1/auth/login

# Railway config matches .railway/railway.ts (needs the linked project and `pnpm install`)
railway config plan
```

### OAuth signing-key rotation dry-run

Run these blocks only during the separately approved production procedure in [MCP.md](MCP.md#rotate-oauth-signing-keys). Use a private Bash terminal. Each block disables shell tracing before reading input, enables `set -euo pipefail`, reports which check failed without printing a token, and preserves its exit status while clearing shell variables. Never pass `OAUTH_JWKS` through CLI arguments, and do not paste the bearer token or command output into CI logs or PR comments. The public JWKS results are safe to retain because `/oauth/jwks` is intentionally public and both checks assert that `d` is absent.

#### Phase 3: confirm overlap publication

After this check passes, either wait the full 10-minute remote-JWKS cache maximum age or restart the MCP service before switching the signer to `[new, old]`. A restart begins with an empty in-memory JWKS cache. Without a restart, the first token signed by the new key triggers the stale-cache refresh after the full maximum age has elapsed.

```bash
set +x
(
set -euo pipefail

rotation_probe_cleanup() {
  local probe_status="$1"
  unset OLD_KID NEW_KID
  trap - EXIT
  exit "$probe_status"
}
trap 'rotation_probe_cleanup "$?"' EXIT

# Enter public key ids shown by the Railway secret editor; kid values are public.
printf 'Retiring public kid: '; IFS= read -r OLD_KID
printf 'New public kid: '; IFS= read -r NEW_KID

# Overlap publication: exactly both expected public keys, eligible metadata, no private d.
if ! curl -fsS https://api.knowtis.app/oauth/jwks | jq -e \
    --arg old "$OLD_KID" --arg new "$NEW_KID" '
      ([.keys[].kid] | sort) == ([$old, $new] | sort) and
      (.keys | length) == 2 and
      all(.keys[];
        .kty == "EC" and .crv == "P-256" and .alg == "ES256" and
        .use == "sig" and (.kid | type) == "string" and (.kid | length) > 0 and
        (has("d") | not)
      )
    ' >/dev/null; then
  printf 'Overlap JWKS check failed.\n' >&2
  exit 1
fi
printf 'Overlap JWKS check passed.\n'
)
```

#### Phases 4 and 6: confirm authenticated access

Run this block after switching to `[new, old]`, and again after retiring the old key with `[new]`.

```bash
set +x
(
set -euo pipefail

rotation_probe_cleanup() {
  local probe_status="$1"
  unset OAUTH_ACCESS_TOKEN TOKEN_KID NEW_KID API_STATUS MCP_STATUS
  trap - EXIT
  exit "$probe_status"
}
trap 'rotation_probe_cleanup "$?"' EXIT

# Drop inherited and automatic exports before reading the token.
set +a
unset OAUTH_ACCESS_TOKEN
printf 'New public kid: '; IFS= read -r NEW_KID

# After [new, old], paste a freshly issued OAuth token without echoing it.
printf 'Fresh OAuth access token: '; IFS= read -rs OAUTH_ACCESS_TOKEN; printf '\n'
if ! TOKEN_KID=$(printf '%s' "$OAUTH_ACCESS_TOKEN" | node -e '
  const token = require("node:fs").readFileSync(0, "utf8");
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) process.exit(1);
  try {
    const header = JSON.parse(Buffer.from(token.split(".")[0], "base64url"));
    if (typeof header.kid !== "string") process.exit(1);
    process.stdout.write(header.kid);
  } catch {
    process.exit(1);
  }
'); then
  printf 'Fresh token protected-header parsing failed.\n' >&2
  exit 1
fi
if [[ "$TOKEN_KID" != "$NEW_KID" ]]; then
  printf 'Fresh token kid is not the expected new public kid.\n' >&2
  exit 1
fi

# JwtStrategy + McpScopeGuard: known new kid, valid notes:read scope and audience => 200.
if ! API_STATUS=$(printf 'header = "Authorization: Bearer %s"\n' "$OAUTH_ACCESS_TOKEN" | \
    curl --disable --config - --silent --show-error --output /dev/null \
      --write-out '%{http_code}' \
      'https://api.knowtis.app/api/v1/notes?page=1&limit=1'); then
  printf 'Authenticated API probe request failed.\n' >&2
  exit 1
fi
if [[ "$API_STATUS" != 200 ]]; then
  printf 'Authenticated API probe failed with HTTP %s.\n' "$API_STATUS" >&2
  exit 1
fi

# Hosted MCP remote-JWKS verification: the same new-key token initializes => HTTP 200.
if ! MCP_STATUS=$(printf 'header = "Authorization: Bearer %s"\n' "$OAUTH_ACCESS_TOKEN" | \
    curl --disable --config - --silent --show-error --output /dev/null \
      --write-out '%{http_code}' --request POST \
      --header 'Content-Type: application/json' \
      --header 'Accept: application/json, text/event-stream' \
      --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"rotation-dry-run","version":"1.0.0"}}}' \
      https://mcp.knowtis.app/mcp); then
  printf 'Authenticated MCP probe request failed.\n' >&2
  exit 1
fi
if [[ "$MCP_STATUS" != 200 ]]; then
  printf 'Authenticated MCP probe failed with HTTP %s.\n' "$MCP_STATUS" >&2
  exit 1
fi
printf 'Fresh token kid, API, and MCP checks passed.\n'
)
```

#### Phase 6: confirm single-key publication

Run this only after deploying `[new]`; unlike the phase 3 check, it requires exactly one published key.

```bash
set +x
(
set -euo pipefail

rotation_probe_cleanup() {
  local probe_status="$1"
  unset NEW_KID
  trap - EXIT
  exit "$probe_status"
}
trap 'rotation_probe_cleanup "$?"' EXIT

printf 'New public kid: '; IFS= read -r NEW_KID

# Retired-key removal: exactly the new public key, eligible metadata, no private d.
if ! curl -fsS https://api.knowtis.app/oauth/jwks | jq -e \
    --arg new "$NEW_KID" '
      [.keys[].kid] == [$new] and
      (.keys | length) == 1 and
      all(.keys[];
        .kty == "EC" and .crv == "P-256" and .alg == "ES256" and
        .use == "sig" and (.kid | type) == "string" and (.kid | length) > 0 and
        (has("d") | not)
      )
    ' >/dev/null; then
  printf 'Single-new-key JWKS check failed.\n' >&2
  exit 1
fi
printf 'Single-new-key JWKS check passed.\n'
)
```

Locally the same health paths are exercised against the built API (`pnpm nx build api && node --env-file=apps/api/.env dist/apps/api/main.js`): `docker stop knowtis-postgres` turns `/api/v1/health` and `/api/v1/health/ready` into 503 with `Database unreachable` (the driver error stays in the log) while `/api/v1/health/ping` stays 200, and they recover once Postgres is back. Without an edge, `X-Real-IP` is client-supplied, so the local spoof check is "fixed `X-Real-IP` + rotating `X-Forwarded-For` stays 429".

## Quick Reference

```bash
# Test health
curl https://<api-domain>/api/v1/health/ping

# View logs (Railway CLI)
railway logs

# Manual deploy (bypassing CI)
railway up --service <SERVICE_ID>
```

## Official Docs

- [Railway Infrastructure as Code](https://docs.railway.com/infrastructure-as-code)
- [Railway Private Networking](https://docs.railway.com/guides/private-networking)
- [Railway Variables Reference](https://docs.railway.com/reference/variables)
- [Vercel Vite Framework](https://vercel.com/docs/frameworks/frontend/vite)

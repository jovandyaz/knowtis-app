# Local Setup

Get Knowtis running locally in one shot, and connect an MCP client (Claude Desktop, Cursor, VS Code) to your local notes.

This guide is the ground truth for onboarding. It documents the exact working sequence plus the friction points that aren't obvious from the scripts.

## TL;DR

```bash
git clone git@github.com:jovandyaz/knowtis-app.git
cd knowtis-app
pnpm run setup   # Node/Docker checks, scaffolds .env files, installs deps, starts Docker, applies migrations
pnpm dev:all     # API (:3333) + Notes (:4200) + Backoffice (:4400)
```

`setup` alone is a pnpm built-in (`pnpm setup` configures pnpm itself), so the `run` is required.

Open <http://localhost:4200>, register, and you're in. To also run the MCP server locally:

```bash
pnpm dev:mcp     # MCP server (:3334)
```

## Prerequisites

| Requirement | Version  | Notes                                                                                                                                                  |
| ----------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Node.js     | **24.x** | `pnpm run setup` rejects older majors (`major < 24`). `nvm install 24 && nvm use 24`.                                                                  |
| pnpm        | ≥ 10.x   | Never use `npm`/`yarn` in this repo.                                                                                                                   |
| Docker      | any      | **Docker Desktop must be running** before `pnpm run setup` — the script only checks `docker info` (no version check) and aborts if the daemon is down. |

## What `pnpm run setup` does

Runs [`tools/setup.mjs`](../tools/setup.mjs) in order, aborting on the first failure:

1. Assert Node major ≥ 24.
2. Assert the Docker daemon is up.
3. Scaffold `.env` from `.env.example` for `apps/api`, `apps/notes`, `apps/mcp` — **idempotent**, never overwrites an existing `.env`.
4. `pnpm install --prefer-frozen-lockfile`.
5. `pnpm docker:up` — Postgres (pgvector/pg16) + Redis.
6. Wait for Postgres to accept connections.
7. `pnpm db:migrate:run` — apply the Drizzle migrations (schema and seeds) to the local DB.
8. `pnpm db:test:prepare` — create and migrate the [test database](#test-database); skipped with a notice when an older `apps/api/.env` lacks `DATABASE_URL_TEST`.

> If you previously created your local DB with `pnpm db:push`, run `pnpm db:baseline` once before `pnpm db:migrate:run` so the existing migrations are marked as applied. See [MIGRATIONS.md](./MIGRATIONS.md).

## Services & ports

| Service            | URL                                   | Start command         |
| ------------------ | ------------------------------------- | --------------------- |
| Frontend (notes)   | <http://localhost:4200>               | `pnpm dev`            |
| Backoffice         | <http://localhost:4400>               | `pnpm dev:backoffice` |
| API                | <http://localhost:3333/api/v1>        | `pnpm dev:api`        |
| API health         | <http://localhost:3333/api/v1/health> | —                     |
| API docs (Swagger) | <http://localhost:3333/api/docs>      | —                     |
| MCP server         | <http://localhost:3334/mcp>           | `pnpm dev:mcp`        |
| MCP health         | <http://localhost:3334/health>        | —                     |
| Collaboration WS   | ws://localhost:3333/collaboration     | (with API)            |
| DB Studio          | —                                     | `pnpm db:studio`      |
| Storybook          | <http://localhost:6006>               | `pnpm storybook`      |
| PostgreSQL         | localhost:5432                        | `pnpm docker:up`      |
| Redis              | localhost:6379                        | `pnpm docker:up`      |

## Test database

The `apps/api` specs create and delete rows, so they run against their own database and never against your dev data. They read only two variables from `apps/api/.env` (or `.env.local`). The test setup copies them over `DATABASE_URL` and `REDIS_URL`, or blanks those when they are unset, so the dev URLs never reach a spec.

```bash
DATABASE_URL_TEST=postgresql://knowtis:knowtis_dev@localhost:5432/knowtis_test
REDIS_URL_TEST=redis://localhost:6379/15
```

Both are in `apps/api/.env.example`; copy them if your `.env` is older. The database name must end in `_test`, or the run aborts.

Create and migrate `knowtis_test`, once and again after pulling new migrations:

```bash
pnpm db:test:prepare
```

It creates the database in the same Postgres if it is missing, then applies the migrations. Re-running it is safe. `pnpm run setup` runs it for you.

Without `DATABASE_URL_TEST` the database specs skip, and without `REDIS_URL_TEST` the Redis specs skip; the run still passes. CI sets both and fails when either is missing, so a skip there never reads as green.

Some Redis specs act server-wide, beyond the db index: pub/sub channels (the Hocuspocus and access-invalidation specs in `apps/api/src/modules/collaboration/`) and `CLIENT PAUSE` (the turn-claim spec) reach a local API on the same Redis server, so stop `pnpm dev:api` before running them, or point `REDIS_URL_TEST` at another Redis.

The vitest evals (`api:eval`, `api:eval-security`, `api:eval-injection-guard`) write and delete rows too, so they use the same two URLs. Without `DATABASE_URL_TEST`, a suite that boots the database fails at startup instead of reaching your dev data.

The sharing probe's six Redis cases stay opt-in: they run only when `SHARING_PROBE_REDIS_URL` points at a separate disposable Redis, as the [protocol probe](SHARING_ACCESS_PROTOCOL.md#protocol-probe) section describes.

## Design tokens build automatically

The design system generates its CSS variables (`packages/design-system/build/css/variables.css`) from token JSON via Style Dictionary. That `build/` directory is **git-ignored**, so a fresh clone doesn't have it. `apps/notes/src/index.css` (and `apps/backoffice/src/index.css`) import `@knowtis/design-system/styles.css`, which in turn imports `build/css/variables.css` — a missing file crashes the Vite dev server with:

```
[plugin:@tailwindcss/vite] Can't resolve '../build/css/variables.css'
```

**You don't need to do anything about this.** The `serve` targets of `notes` and `backoffice` declare `dependsOn: ["^build"]` (`apps/*/project.json`), and `build` inherits the same from `targetDefaults` in `nx.json`, so Nx runs `design-system:build` (which regenerates the tokens) before the app starts, on any of `pnpm dev`, `pnpm dev:backoffice`, `pnpm dev:all`, or `pnpm build`. The result is cached, so it's a one-time cost.

If you ever want to regenerate tokens by hand (e.g. after editing `packages/design-system/tokens/*.json`):

```bash
pnpm nx build design-system
```

## Getting past the login wall to reach Settings

Two things trip up first-time local runs:

1. **Settings is a modal, not a route.** There is no `/settings/integrations` URL — open it from the user menu (bottom-left avatar → **Settings**). The modal only renders for a signed-in, **non-anonymous** user.
2. **Register sends a 6-digit code, and local dev prints it instead of mailing it.** After you register, the app shows "Check your email". With `EMAIL_PROVIDER=console` (the `.env.example` default) the API terminal logs the whole message at `DEBUG`, including `Your verification code is 123456` and the `/verify-email?token=…` link — type the code there, or later from the banner's **Verify now**. Settings does not depend on it; only the actions the [verified-identity gate](PERMISSIONS.md#verified-identity-gate) covers do (widening a note's link or its sharing — never narrowing — plus MCP keys, BYOK keys, approving an OAuth app connection), and that gate is always enforced. If the log is gone, the DB shortcut still works:

```bash
docker exec knowtis-postgres psql -U knowtis -d knowtis \
  -c "UPDATE users SET email_verified_at = now() WHERE email = 'you@example.com';"
```

The banner goes away on the next profile load — sign out and in to see it immediately. (DB user and database are both `knowtis`, per `apps/api/.env`.)

## AI / copilot (optional)

Nothing AI works out of the box: `ai_enabled` has no seeded row and a missing flag reads **off**, so turn it on from the backoffice **AI Config** page (or `PUT /api/v1/flags/:key` with an admin JWT) — the copilot's HTML artifact drafts also need `html_artifacts` on, only through that endpoint; every other AI/agent capability below is gated purely by whether its env var is set.

- **`OPENROUTER_API_KEY`** is the one key the defaults need: the seeded platform resolutions (`ai_model_resolutions`) are all `openrouter:*` models, so without it (or a key stored from the backoffice) no intent can serve a turn until an admin pins a model from another provider. `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and `GOOGLE_GENERATIVE_AI_API_KEY` are optional and only matter if you select models from those providers.
- **`ANTHROPIC_API_KEY`** is required for the Anthropic-gated suites of `pnpm nx run api:eval` — the harness drives `anthropic:claude-sonnet-5` and its `llm-rubric` grader is Anthropic regardless of `AI_EVAL_MODEL`. Each suite self-skips without its provider key, so a run without it exits 0 having done nothing. `VOYAGE_API_KEY` and `TAVILY_API_KEY` light up the retrieval/memory and web-search suites — and the copilot's hybrid retrieval, long-term memory and web tools, which run whenever those keys are present.
- **`BYOK_ENCRYPTION_KEY`** (32 bytes, base64) is only needed if you want to test bring-your-own-key.

Every AI variable and its default is in [AI.md → Environment Variables](AI.md#environment-variables); which capability each one gates is in [AI.md → Feature flag](AI.md#feature-flag).

## Connecting an MCP client locally

The MCP server exposes your notes to AI clients. There are two auth paths.

### API key (works out of the box locally)

OAuth "click to connect" is purely env-gated — no flag. It activates once the OAuth env is set on both services (below); until then, discovery stays dormant and clients fall back to API keys.

1. Sign in (see above), open **Settings → Integrations**.
2. Expand **Advanced: API keys** → **Create API Key** → pick a permission level (the dialog defaults to read + write; the API's own default when `scopes` is omitted is `notes:read`) → copy the `knowtis_mcp_...` key.
3. Point your MCP client at `http://localhost:3334/mcp` with `Authorization: Bearer knowtis_mcp_...`.

Sanity check the server:

```bash
curl -s http://localhost:3334/health          # {"status":"ok",...}
```

### OAuth (to exercise the browser connect flow / scope challenge)

The one-click connector in **Settings → Integrations** is the primary path in production. To exercise the OAuth pieces locally, point the MCP server at an OAuth issuer + resource URL.

**The MCP server needs an OAuth issuer + resource URL.** Add to `apps/mcp/.env` and restart `pnpm dev:mcp`:

```bash
MCP_OAUTH_ISSUER=http://localhost:3333
MCP_RESOURCE_URL=http://localhost:3334/mcp
```

With those set, the unauthenticated `401` now advertises the full scope set (this is what lets a client request write/share/refresh, not just read):

```bash
curl -si -X POST http://localhost:3334/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  | grep -i www-authenticate
# Bearer resource_metadata="...", scope="notes:read notes:write notes:share offline_access"
```

See [MCP.md](./MCP.md) for the full protocol details (discovery, PKCE, scopes, endpoints).

## Troubleshooting

| Symptom                                              | Cause                                                                      | Fix                                                                                      |
| ---------------------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `Docker is not running` on `pnpm run setup`          | Daemon down                                                                | Start Docker Desktop, re-run `pnpm run setup`.                                           |
| `Can't resolve '../build/css/variables.css'` overlay | Tokens not built (very old checkout without the `serve` dependsOn)         | `pnpm nx build design-system`, then restart. On current `main` this is automatic.        |
| `Node 24.x required`                                 | Wrong Node                                                                 | `nvm install 24 && nvm use 24`.                                                          |
| "Your email address hasn't been verified yet" stays  | The code was never typed in (local dev only logs it)                       | Copy the 6-digit code from the API terminal into **Verify now**, or run the SQL above.   |
| MCP OAuth discovery returns `404`                    | OAuth env (`MCP_OAUTH_ISSUER`/`MCP_RESOURCE_URL`, API's `OAUTH_*`) not set | Set the OAuth env vars (see above), or use the API-key path.                             |
| `role "postgres" does not exist`                     | Wrong psql user                                                            | The local DB user is `knowtis`, not `postgres`.                                          |
| Port already in use (`4200`/`3333`/`3334`)           | Stale dev server                                                           | `pnpm dev:stop` (kills stale `nx serve` processes), or `lsof -ti:4200 \| xargs kill -9`. |

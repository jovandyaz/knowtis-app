# Backoffice

Internal admin panel. Isolated from the end-user `notes` app — separate bundle, separate Vercel project, role-gated (`admin`).

## Pages

`src/routes/_authenticated/`: dashboard (`index`), `users`, `audit`, `ai-metrics` (spend/token/request charts) and `ai-config` — the single AI-ops surface, including the `ai_enabled` toggle (there is no separate feature-flags page or route). Outside that layout: `/login`, for signed-out visitors, and `/forbidden`, for signed-in non-admins (`src/routes/login.tsx`, `forbidden.tsx`); anyone else is redirected to where they belong. Route files hold the access gates and mount the page components in `src/pages/`; chart components live in `src/components/charts/`.

The **AI Config** page (`src/pages/AiConfigPage.tsx`) composes `src/components/ai-config/`: `AiConfigStatusHeader`, `CatalogAlerts`, `ConfigSection` (section shell), `PlatformResolutionsSection` (what each platform intent serves, its active model, its pending model with the gate verdict, its selector's candidate, and **Release pin** / **Roll back**), `ModelsSection` (which model each kind of turn runs on), `RoutingSection` (the fallback chain order), `UpstreamSection` (the OpenRouter upstream allowlist), `ReasoningSection` (the global reasoning-effort default), `ProvidersSection` with a `ProviderCard` per provider (stored key, enablement, the **Test connection** verdict with the listed model count), `CatalogSection` + `PromotedTable` / `CandidatesTable` for the open-tier catalog, and `ConfigSourceCell` (its `ConfigSourceBadge` is shared with `PlatformResolutionsSection`), which badges every setting `custom` / `default` / `stale` — `stale` destructively, next to the stored value the runtime is ignoring. `assignable-model-options.ts` is what limits the model pickers in `ModelsSection` / `RoutingSection` to models a keyed, enabled provider can actually route; `useForkedDraft.ts` keeps a local edit only while the server value it forked from is unchanged; `serving-roles.ts` holds the serving-role helpers. See [docs/AI.md](../../docs/AI.md).

## Local development

```bash
cp apps/backoffice/.env.example apps/backoffice/.env
pnpm dev:api          # API on :3333
pnpm dev:backoffice   # app on :4400
```

`.env.example` has a single variable, `VITE_API_URL`. It is required outside development, where a missing value fails at load; a development build defaults to `http://localhost:3333/api/v1` (`libs/api-client/src/lib/config.ts`).

Seed an admin user: `pnpm db:seed:admin` (runs `nx seed-admin api`).

## Deploy constraints

- **Same-site hosting required:** the refresh-token cookie is `SameSite=Lax`, so the backoffice must be served from the same registrable domain as the API (e.g. `admin.knowtis.app`). Cross-domain hosts (e.g. `*.vercel.app` previews against the production API) will not carry the session cookie.
- **CORS:** set `BACKOFFICE_URL` on the API (Railway) to the backoffice origin before the first deploy.
- **Vercel:** CI-driven via `deploy-backoffice` in `.github/workflows/ci.yml` using `--local-config=apps/backoffice/vercel.json`; requires the `VERCEL_PROJECT_ID_BACKOFFICE` secret.

# Authentication System

## Overview

JWT-based auth with refresh token rotation, email verification, and password reset. Follows **DDD/Clean Architecture** (Ports & Adapters) with the Result pattern via `neverthrow`.

| Layer    | Technology                                                                                                   |
| -------- | ------------------------------------------------------------------------------------------------------------ |
| Backend  | NestJS 11, Passport.js, JWT (HS256, `iss: knowtis-api`, `aud: knowtis:access` / `knowtis:refresh`), bcryptjs |
| Database | PostgreSQL 16, Drizzle ORM                                                                                   |
| Frontend | React 19, TanStack Query, Zustand, react-hook-form, Zod                                                      |

| Token                      | TTL                                              | Source                                           |
| -------------------------- | ------------------------------------------------ | ------------------------------------------------ |
| Access token (JWT)         | 15 minutes                                       | env `JWT_EXPIRES_IN`                             |
| Refresh token (JWT)        | 7 days                                           | env `JWT_REFRESH_EXPIRES_IN`                     |
| Email verification (link)  | 24 hours                                         | constant (`@jovandyaz/auth`, hardcoded)          |
| Email verification (code)  | 15 minutes                                       | constant (`@jovandyaz/auth`, hardcoded)          |
| Password reset             | 1 hour                                           | constant (`@jovandyaz/auth`, hardcoded)          |
| Session                    | 7 days                                           | constant (`@jovandyaz/auth`, hardcoded)          |
| Native session (idle)      | 30 days, renewed by each refresh                 | constant (`@jovandyaz/auth`, hardcoded)          |
| Native session (absolute)  | 90 days from the family's start; none for guests | constant (`@jovandyaz/auth`, hardcoded)          |
| Native refresh token (JWT) | until its session expires                        | the session expiry, not `JWT_REFRESH_EXPIRES_IN` |

> Only the JWT TTLs are env-configurable. The verification/reset/session windows are constants in [`packages/auth/src/lib/constants.ts`](../packages/auth/src/lib/constants.ts) (`VERIFICATION_TOKEN_EXPIRY_MS`, `VERIFICATION_CODE_EXPIRY_MS`, `RESET_TOKEN_EXPIRY_MS`, `SESSION_EXPIRY_MS`, `NATIVE_SESSION_IDLE_MS`, `NATIVE_SESSION_ABSOLUTE_MS`) — alongside the code's attempt cap (`VERIFICATION_CODE_MAX_ATTEMPTS`, 5) and resend cooldown (`VERIFICATION_RESEND_COOLDOWN_MS`, 60 seconds).

---

## Architecture

```
packages/
├── auth/                  # Core: types, errors, value objects, events, constants
├── auth-react/            # React: store, hooks, provider, token storage, schemas
└── auth-nestjs/           # NestJS: handlers, ports, guards, strategies, module

apps/api/src/modules/auth/
├── auth-session.controller.ts   # anonymous, login, register, refresh, logout
├── auth-account.controller.ts   # forgot/reset password, verify-email (link + code), resend, me
├── application/services/        # AnonymousAuthService
├── dto/                         # Request validation (class-validator)
├── guards/                      # JsonContentTypeGuard (session routes)
├── infrastructure/              # Adapters: Drizzle repos, Bcrypt, JWT
├── tasks/                       # AuthCleanupTask (cron)
├── utils/cookie.utils.ts        # Refresh-cookie names, domain, set/clear helpers
├── utils/native-client.ts       # Native app detection: Knowtis-Client + exact Origin
└── utils/no-store.middleware.ts # Cache-Control: no-store on every session route
```

> Package APIs are documented in each package README: [`@jovandyaz/auth`](../packages/auth/README.md), [`@jovandyaz/auth-react`](../packages/auth-react/README.md), [`@jovandyaz/auth-nestjs`](../packages/auth-nestjs/README.md). How the app wires them is in [Packages](#packages) below.

**Dependency flow:**

```
Controller → Handlers (use cases) → Domain Ports ← Infrastructure (adapters)
```

Handlers depend on **port interfaces** (injected via NestJS DI with `Symbol` tokens). Infrastructure implements those ports.

| Token                                 | Interface                          | Implementation                            |
| ------------------------------------- | ---------------------------------- | ----------------------------------------- |
| `USER_REPOSITORY`                     | `UserRepository`                   | `DrizzleUserRepository`                   |
| `SESSION_REPOSITORY`                  | `SessionRepository`                | `DrizzleSessionRepository`                |
| `PASSWORD_HASHER`                     | `PasswordHasher`                   | `BcryptPasswordHasher`                    |
| `TOKEN_SERVICE`                       | `TokenService`                     | `JwtTokenService`                         |
| `EMAIL_SERVICE`                       | `EmailService`                     | `AuthEmailService`                        |
| `PASSWORD_RESET_TOKEN_REPOSITORY`     | `PasswordResetTokenRepository`     | `DrizzlePasswordResetTokenRepository`     |
| `EMAIL_VERIFICATION_TOKEN_REPOSITORY` | `EmailVerificationTokenRepository` | `DrizzleEmailVerificationTokenRepository` |

> Email delivery goes through the [`@jovandyaz/email-nestjs`](../packages/email-nestjs) package: `AuthEmailService` renders templated, i18n messages via [`@jovandyaz/email`](../packages/email) and sends them with a provider selected by `EMAIL_PROVIDER` — `ResendSender` (`'resend'`) or `ConsoleSender` (`'console'`).

---

## Authentication Flows

### Register

`POST /auth/register` → validate email/password VOs → check uniqueness → hash password → create user → generate tokens → create session → send verification email (async) → set refresh cookie → `201 { user, tokens: { accessToken } }`

### Login

`POST /auth/login` → Passport `LocalStrategy` → verify credentials → generate tokens → create session → set refresh cookie → `200 { user, tokens: { accessToken } }`

The session is stored only while the user still has the password hash that was verified (`createIfPasswordUnchanged`). That check locks the `users` row `FOR SHARE` until the session is stored, so a password reset either finds the session and revokes it or makes the login fail with `401`. `FOR KEY SHARE` is not enough: it does not re-check the hash after waiting. A login refused this way may already have moved the guest's notes into the account; they are there after the next sign-in. The hash never leaves `LoginUserHandler`, so `login` accepts only the object `validateCredentials` returned.

For a web client the wire `tokens` object carries **only `accessToken`** (`AuthSessionController.respondWithTokens`); the refresh token travels in the cookie. A [native client](#native-clients) gets `refreshToken` too, and no cookie. The shared `AuthResponse` type in `@jovandyaz/auth` still declares `tokens: AuthTokens` with a `refreshToken` field, so the type is wider than the response — consumers must not rely on `tokens.refreshToken` being present.

### Token Refresh

`POST /auth/refresh` → read refresh token from the HttpOnly cookie, falling back to `refreshToken` in the JSON body (`RefreshTokenDto`) → verify + hash → find session → check expiry → sign new tokens **in the same family** → `SessionRepository.rotate` stores the successor and stamps the old session, or revokes the family → set new cookie → `200 { accessToken }`

**Rotation & token-family theft detection:** Refresh tokens are grouped by a `familyId` (issued at login). Each refresh stamps the current session `rotatedAt` and issues a fresh token in the same family. Reusing an already-rotated (or missing) token **past a 30s grace window** (`REFRESH_TOKEN_GRACE_MS`) is treated as theft → `rotate` revokes only **that family**, never every session the user owns. A token whose session is already gone revokes the family its signed `familyId` names (`deleteByFamilyId`). The grace window lets concurrent tabs refresh simultaneously without a false-positive theft signal. Legacy tokens carrying no `familyId` (pre-rotation) are simply rejected. Each refresh prunes the sessions **of its own family** that were rotated before the grace window, except the one it was given.

**Recovery of a native session:** a rotated token whose signed claims say `client: 'native'` is rotated again past the grace window, as long as no other session of the family was rotated at the same time or later, which means its successor was never rotated. That happens when the app dies, or fails to write the Keychain, between the rotation and storing its response. That successor is deleted, the handler logs `Recovered family …` at `warn`, and presenting the deleted successor later revokes the family. A web token in the same position is still treated as theft. The security cost and the limits are in [ADR 0005](adr/0005-native-clients-carry-the-refresh-token-in-the-body.md#consequences).

**Atomicity:** `rotate` decides and writes in one transaction. It locks the `users` row `FOR KEY SHARE`, then takes an advisory lock on the family, then re-reads the presented session. Every comparison with `rotated_at` uses the database clock (`clock_timestamp()`). `deleteByFamilyId` takes the same family lock, and `deleteAllByUserId` and `deleteAllByUserIdExceptFamily` lock the `users` row `FOR UPDATE`, so a revocation concurrent with a rotation never misses the successor. A failed `rotate` leaves the presented token live and answers `500`. `rotate` gives up on a lock after 5 seconds (`lock_timeout`), so queued refreshes cannot hold every pooled connection. The limit counts per lock, so a rotation that waits for several can take longer in total. It covers every wait before the token is classified, so a replayed token can get a `500` without revoking its family on that attempt; it gets no tokens either. Once `rotate` has classified a token as reused, the revoke waits without a limit, as every other revocation does, because giving up would leave sessions live.

**Log lines:** reuse is logged at `warn` before the family is revoked, so the signal survives a failed revocation. The line starts with `Refresh token reuse` and comes from one of two loggers: `DrizzleSessionRepository` when `rotate` decides it, and `RefreshTokensHandler`, with `(no session)`, when the token has no session left. A refresh that waited out a logout, a guest merge or a revoke-all finds no family left, and `RefreshTokensHandler` logs `Family … ended while its refresh was waiting` instead. The client gets `TOKEN_REUSE_DETECTED` in both cases.

**Native session lifetime:** a session opened with `SessionContext.client: 'native'` signs `client: 'native'` and `familyIssuedAt` (epoch seconds when the family began) into both tokens, and rotation carries both forward unchanged. Each session then expires at the earlier of `now + NATIVE_SESSION_IDLE_MS` and the family start plus `NATIVE_SESSION_ABSOLUTE_MS` (`resolveSessionExpiry`); a guest (`isAnonymous`) gets only the idle window, because it has no credential to sign back in with and a capped guest would lose its identity and, once the guest cleanup runs, its notes. The refresh JWT `exp` matches that expiry, so a refresh after the absolute cap is refused by `verifyRefreshToken` with `INVALID_REFRESH_TOKEN` before any session is read. `RefreshTokensHandler` checks the cap again as defence in depth: a registered native token past it, or one carrying no `familyIssuedAt`, revokes the whole family (`deleteByFamilyId`) and fails with `SESSION_EXPIRED`. The family start lives only in the signed token, so there is no `sessions` column for it. Web sessions carry neither claim and keep `SESSION_EXPIRY_MS` and `JWT_REFRESH_EXPIRES_IN`.

### Logout

`POST /auth/logout` → read refresh token from the HttpOnly cookie (or `refreshToken` in the JSON body) → verify it → delete every session of the **family** its signed `familyId` names → clear cookie → `204`. A valid token ends its family even when its own session was replaced, or deleted by a [recovery](#token-refresh). An invalid or expired token ends nothing: its row can outlive it until the nightly cleanup, and must not end a live successor. Returns `204` and clears the cookie whether or not a session was found; if the revoke itself fails it answers `500` and keeps the cookie, so the logout can be retried. `auth.logout` is emitted only when a session was deleted. Ending the family, on the web too, means a token issued by a concurrent refresh does not outlive the logout. Because `JwtStrategy` requires a live session for every session-bound access token, this also invalidates the still-unexpired access token immediately (see [Security](#security)).

### Email Verification

Registering emails both a link and a 6-digit code, stored as one row hashed with the server-side `TOKEN_HASH_KEY`.

**Link (public):** `POST /auth/verify-email` → hash token → validate expiry (24h) → revoke every session → mark email verified → delete the verification rows.

**Code (authenticated):** `POST /auth/verify-email/code` → count the attempt → compare in constant time → validate expiry (15 min) → revoke every session **except the caller's own family** → mark email verified → delete the verification rows. Capped at `VERIFICATION_CODE_MAX_ATTEMPTS` (5) guesses; the spent row is kept so the cap cannot be reset by resending. The controller refuses with `403` any caller whose token carries no `familyId` (MCP-exchanged or OAuth tokens): typing the code proves ownership only together with a live session, and there is no family to spare.

Every path that can verify an address emits `AuthEventName.EMAIL_VERIFIED`, carrying the `source` that did it — `code`, `link` or `password_reset` — so the funnel can tell which one moved the rate.

**Resend:** `POST /auth/resend-verification` (authenticated) — refuses within `VERIFICATION_RESEND_COOLDOWN_MS` (1 min) of the current row, otherwise replaces it and emails a fresh link and code.

Three refusals share the `429`: the per-code cooldown (`code: RESEND_COOLDOWN`), the attempt cap (`code: TOO_MANY_VERIFICATION_ATTEMPTS`) and the endpoint throttle — 10 per 15 minutes on the code check, 3 on the resend — which is the only one carrying no code at all. All three answer with `Retry-After` in RFC 9110 delta-seconds, never an HTTP-date. The two auth refusals round up and floor at `1`, and quote the wait actually left rather than the fixed window — a cooldown refused 55s into its minute says `5`. The attempt cap quotes the wait until a _resend_ becomes possible, since a new code is the only way out of a spent budget. The value is not duplicated into the body: the header is authoritative, and `buildCorsOptions` lists it in `exposedHeaders` because CORS otherwise hides every non-safelisted response header from a cross-origin frontend.

`HttpClient` parses it into `ApiClientError.retryAfterMs` on every failed response, not only these three. Only the delta-seconds form is honoured: resolving an HTTP-date needs the client clock, and a clock running behind would hold an action back far longer than the server asked. Missing, unusable or already-elapsed reads as no guidance, never `NaN`. `useResendCooldown` counts down whatever the cooldown refusal named and falls back to `VERIFICATION_RESEND_COOLDOWN_MS` when it named nothing, and shows no notice beside it — the button already names the wait, so anything else would contradict it; the attempt cap holds the resend for the wait it quoted; the throttle still withdraws the resend rather than counting down, because its wait is minutes rather than seconds. No single test spans server exposure and browser read — jsdom's fetch has no CORS layer — so `cors-origins.spec.ts` pins the exposure and `retry-after.test.ts` pins the parse.

On the client, `verifyErrorKey` in `useVerifyEmailCodeForm` gives each refusal its own copy: a wrong code, a spent attempt budget (quoting the resend wait), and — because the endpoint throttle carries no `code` — any bare `429` reads as `verifyEmail.codeThrottled` rather than a generic failure. A resend answered `409 EMAIL_ALREADY_VERIFIED` says so and withdraws the button.

### Verifying from the app

- **Registration** ends on `VerifyCodeStep`: the code field, the resend held for the cooldown that just started, and _Skip for now_. Verification is never forced at sign-up; the account is nudged, then refused at the point of need.
- **`VerifyEmailBanner`** sits in the app shell for every signed-in, non-anonymous account whose profile reports `emailVerifiedAt: null` (see [PERMISSIONS.md](PERMISSIONS.md#verified-identity-gate)); its copy names what verification unlocks. Dismissal is remembered per identity in `sessionStorage`.
- **`VerifyEmailDialog`** is mounted once in `_app` and driven by `verify-email.store`. The banner, every gated refusal (`useVerifyEmailGate().handleError`) and the copilot's `AGENT_EMAIL_NOT_VERIFIED` open it in place, so the user never leaves what they were doing. Its resend starts unheld because no code was just sent. A successful code returns the mutation only after the profile has been refetched, so the banner is gone by the time the dialog closes.
- **The link while signed in.** Redeeming the link revokes every session of its owner, including the one clicking it, so `guardVerifyEmailRoute` (the `/verify-email` `beforeLoad`) redirects a signed-in account to the dashboard and opens the dialog with an explanation instead of redeeming. It lands on `ROUTES.DASHBOARD`, not `/`, because the app root creates a fresh note whose editor would take the focus the dialog needs. An account that is already verified is sent to the dashboard with no dialog. A session that turns out dead during `_app` load closes any pending dialog before redirecting to login, so the intent never greets the next account on that tab.
- **`VerifyEmailPage`** serves signed-out and anonymous visitors: it redeems the token, scrubs it from the URL with a `replace` navigation, maps `400/404` to "invalid or expired", `409` to "already verified" and a bare `429` to the throttled copy, and offers a resend only to a signed-in, non-anonymous visitor.

### Password Reset

`POST /auth/forgot-password` (always returns success, prevents email enumeration) → if user exists: generate token → send email → `POST /auth/reset-password` → validate token + expiry → hash new password → update user → **invalidate all sessions** → delete the reset token. The token goes last, so a revocation that fails can be retried with the same link.

A completed reset also marks an unverified email as verified — reading the reset link proves inbox ownership — and emits `EMAIL_VERIFIED` with `source: 'password_reset'`.

### Anonymous Users

`POST /auth/anonymous` → mint an anonymous user (`is_anonymous = true`, `provider = 'anonymous'`, synthetic email `anon-<uuid>@anonymous.knowtis.local`) → issue the standard access + refresh token pair (refresh in the cookie) → `201 { user, accessToken }`.

Passing `anonymousToken` in the body reuses the same identity instead of minting a new user, but only for a token whose lifetime (`exp - iat`) exceeds one hour (`MIN_EXCHANGEABLE_TOKEN_LIFETIME_SECONDS` in `AnonymousAuthService.resolveExistingAnonymousUser`). Anonymous access tokens are issued with the standard 15-minute `JWT_EXPIRES_IN`, so a current token never qualifies and the call mints a **new** anonymous user; the branch exists to migrate legacy long-lived anonymous tokens, which is the only case where the notes app sends it (`legacyAccessToken` in `apps/notes/src/auth/anonymous-session.ts`). Day-to-day continuity for an anonymous visitor comes from `POST /auth/refresh` with the cookie.

**Migration to a real account:** `login` and `register` accept optional `anonymousUserId` + `anonymousToken`. After authenticating, the anonymous token is verified as an identity proof (`verifyMigrationProof` — signature + claims + DB match, expiry ignored) and the anonymous user's data (notes, AI usage) is migrated via `DrizzleAnonymousDataMigrationRepository`. A refused proof, or a source that is no longer a guest, is logged and the login or registration goes on without moving anything. Any other failure answers `503` and issues no tokens, so the client keeps the guest's credential and can retry. `login` migrates before it opens a session. `register` has already created the account by then, so it revokes the new session first, and logging in retries the migration. What the notes app sends and shows is in [Session ownership](#session-ownership).

**Cleanup:** `AuthCleanupTask` (`@Cron`, daily 03:00) prunes stale anonymous users, expired email verification rows and expired sessions.

### Native clients

The Capacitor iOS app carries the refresh token itself instead of in the `rid` cookie. `resolveNativePlatform` (`utils/native-client.ts`) treats a request as native only when **both** hold: `Knowtis-Client` is exactly `ios` (no trimming or case folding) **and** `Origin` is exactly the iOS WebView origin, `NATIVE_ORIGINS.ios` (`capacitor://localhost`). Android is not accepted yet: `Knowtis-Client: android` from `https://localhost` gets the web flow like any other caller. Any page can send the header, but the browser sets `Origin` itself, so a web origin sending it (even a script injected into the web app) still gets the web flow: refresh cookie, no refresh token in the body, `SESSION_EXPIRY_MS` lifetime. Nothing in the request body takes part in the decision.

A native request skips every cookie helper, so no native response carries `Set-Cookie`:

| Route                                     | Native response                                   |
| ----------------------------------------- | ------------------------------------------------- |
| `POST /auth/login`, `POST /auth/register` | `{ user, tokens: { accessToken, refreshToken } }` |
| `POST /auth/anonymous`                    | `{ user, accessToken, refreshToken }`             |
| `POST /auth/refresh`                      | `{ accessToken, refreshToken }`, the rotated pair |
| `POST /auth/logout`                       | `204`; the family of the body token is gone       |

Native `refresh` and `logout` read only `refreshToken` from the JSON body and ignore any `rid` or `rid_bo` cookie; a native `refresh` without it is a `400`, a native `logout` without it is a no-op `204`. Login, register and anonymous open the session with `SessionContext.client: 'native'`, which gives it the [native lifetime](#token-refresh). A refresh keeps whatever lifetime the token's signed claims name, so the transport a refresh arrives on never changes it.

Every response of `AuthSessionController`, web and native, carries `Cache-Control: no-store` (RFC 6749 §5.1). `AuthModule` applies the `noStore` middleware to the controller's routes, so refusals from a guard or the validation pipe carry it too. Only a body the JSON parser rejects goes without it: the parser runs before any module middleware, and that response carries no token.

The app's side of the contract, from the Keychain to what survives a reinstall, is in [The session in the iOS app](#the-session-in-the-ios-app).

`buildAllowedOrigins` adds `NATIVE_ORIGINS.ios` to the CORS allowlist in every environment, which the Socket.IO adapter shares. `buildCorsOptions` sets no `allowedHeaders`, so a preflight reflects the requested headers and `Knowtis-Client` passes without its own entry.

---

## API Reference

All endpoints prefixed with `/api/v1/auth`. Swagger available at `/api/docs` in development.

`GET /auth/me` (authenticated, `JwtAuthGuard`) returns the current user profile (`{ user }`).

---

## Security

- **Passwords:** bcrypt, **12 rounds** by default, overridable with `BCRYPT_ROUNDS` (`BcryptPasswordHasher`). Min 8 chars, uppercase, number, special char. Rules shared between frontend and backend via `getPasswordChecks()` from `@jovandyaz/auth`.
- **Access tokens are session-bound, not stateless.** `JwtStrategy.validate` (in `@jovandyaz/auth-nestjs`) accepts an HS256 session token only if `iss` is `knowtis-api`, `aud` is `knowtis:access`, the payload carries a `familyId`, **and** `SessionRepository.hasLiveSessionForFamily(familyId)` is true. Logout, password reset and email verification delete sessions, so the matching access tokens stop working immediately rather than at `exp`. The same strategy also verifies **ES256** tokens minted by the MCP authorization server (`additionalPublicKeys`, derived from `OAUTH_JWKS` in `auth.module.ts`); tokens carrying a `source` claim (MCP key exchange, OAuth) have no session and skip that check — `McpScopeGuard` gates them instead (see [MCP.md](MCP.md#auth-flow)).
- **Refresh cookie:** the refresh token is an **HttpOnly** cookie (`SameSite=Lax`, `path=/api/v1/auth`, `Secure` in production, `maxAge` hardcoded to 7 days in `cookie.utils.ts`) and is stored as an **HMAC-SHA256 hash**, keyed by `TOKEN_HASH_KEY`, in the database (never plaintext). There are **two cookie names**: `rid` for the notes app and `rid_bo` for the backoffice; `resolveRefreshCookieName` picks `rid_bo` only when the request `Origin` matches `BACKOFFICE_URL`, so the two frontends sharing one API origin cannot rotate each other's token. In production the cookie `Domain` is derived from `FRONTEND_URL` (`deriveCookieDomain`, the last two host labels, e.g. `.knowtis.app`); every auth response also clears any legacy host-only cookie of the same name (`clearLegacyHostOnlyCookie`). `Lax` keeps the cookie off cross-site POST requests, so another site cannot spend a victim's session; it does not stop another page from replacing or clearing the cookie, which the next rule covers. Email/reset tokens (link and 6-digit code alike) are hashed the same keyed way — the HMAC key is what stops a stolen hash from being brute-forced offline, which matters for the code's low entropy. Link tokens are generated with `crypto.randomBytes(32)`; the code with `crypto.randomInt(0, 1_000_000)`.
- **Session routes accept only declared JSON:** `login`, `register`, `refresh`, `logout` and `anonymous` answer `415` unless the request declares `Content-Type: application/json`, even when it has no body (`JsonContentTypeGuard`). Without that, a form posted from any site, or a bodyless `fetch` from a sibling `knowtis.app` subdomain, could log a visitor out or swap their session for a new guest's, because the browser stores the cookie the response sets. `logout` and `anonymous` read a body when there is one, but act without it. The next rule is what keeps a form from logging a visitor in to the attacker's account. Neither a form nor a `no-cors` `fetch` can declare JSON, and any other cross-origin `fetch` that does needs a CORS preflight, which only the origins in `buildAllowedOrigins` pass.
- **Form-encoded bodies:** the API answers `415` to every `application/x-www-form-urlencoded` body (`applyBodyParsersExcludingOauth`), except on the paths `oidc-provider` owns: `/oauth/*`, `/.well-known/oauth-authorization-server` and `/.well-known/openid-configuration`.
- **Refresh token rotation:** Each refresh rotates the token within its family. Reuse past the grace window → the **token family** is revoked (not all user sessions), except for a native token whose successor was never rotated, which is recovered. See [Token Refresh](#token-refresh).
- **Rate limiting:** `@nestjs/throttler` through one app-wide guard that spends each budget per registered user and falls back to the IP for anonymous and unauthenticated callers. Exceeding → `429`. Per-route `@Throttle` budgets: `login` 5 / 15 min, `register` 3 / 15 min, `refresh` 10 / min, `anonymous` 3 / min, `forgot-password` 3 / 15 min, `reset-password` 5 / 15 min, `verify-email` 5 / 15 min, `verify-email/code` 10 / 15 min, `resend-verification` 3 / 15 min. `logout` and `me` use the app-wide default.
- **Email enumeration:** `forgot-password` always returns success regardless of email existence.
- **Session management:** Password reset invalidates all sessions. Logout invalidates every session of that login (its token family). Metadata (user agent, IP) stored for audit.
- **Email service:** Delivery runs through `@jovandyaz/email-nestjs` and is selected by `EMAIL_PROVIDER`. **Resend** is the production provider (`ResendSender`, requires `RESEND_API_KEY`); the `console` provider (`ConsoleSender`) only logs emails and is for local development.

### Environment variables

| Variable                 | Required | Default                              | Description                                                                                                                                                                                                              |
| ------------------------ | -------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `JWT_SECRET`             | Yes      | —                                    | Access token signing key                                                                                                                                                                                                 |
| `JWT_REFRESH_SECRET`     | Yes      | —                                    | Refresh token signing key                                                                                                                                                                                                |
| `TOKEN_HASH_KEY`         | Yes      | —                                    | HMAC key for every stored token hash (sessions, resets, email verification) and BYOK key fingerprints. 32 bytes, base64 (`openssl rand -base64 32`). Read via `getOrThrow` at boot, so the API will not start without it |
| `JWT_EXPIRES_IN`         | No       | `15m`                                | Access token TTL                                                                                                                                                                                                         |
| `JWT_REFRESH_EXPIRES_IN` | No       | `7d`                                 | Refresh token TTL                                                                                                                                                                                                        |
| `BCRYPT_ROUNDS`          | No       | `12`                                 | bcrypt cost factor for password hashes                                                                                                                                                                                   |
| `RATE_LIMITING_ENABLED`  | No       | `true`                               | `false` skips every `@nestjs/throttler` route budget; the `/oauth` tiers and AI budgets are separate. For disposable test environments only, refused when `NODE_ENV=production`                                          |
| `FRONTEND_URL`           | No       | `http://localhost:4200`              | Base URL for email links; in production also the source of the refresh cookie `Domain`                                                                                                                                   |
| `BACKOFFICE_URL`         | No       | —                                    | Origin of the backoffice app; requests from it get the `rid_bo` refresh cookie instead of `rid`                                                                                                                          |
| `EMAIL_PROVIDER`         | No       | `console`                            | Email sender: `resend` (prod) \| `console` (dev)                                                                                                                                                                         |
| `RESEND_API_KEY`         | Cond.    | —                                    | Resend API key (required when `EMAIL_PROVIDER=resend`)                                                                                                                                                                   |
| `EMAIL_FROM`             | No       | `Knowtis <noreply@mail.knowtis.app>` | Default sender address                                                                                                                                                                                                   |
| `NODE_ENV`               | No       | `development`                        | Outside `production`, `EMAIL_PROVIDER=console` logs the rendered message body — the only way to read a verification code or reset link locally                                                                           |

---

## Database Schema

Four tables: `users`, `sessions`, `email_verification_tokens`, `password_reset_tokens`.

- **`users`** — `id` (uuid PK), `email` (unique), `name`, `avatar_url`, `provider` (default `'local'`; `'anonymous'` for anonymous users), `provider_id`, `password_hash`, `locale`, `is_anonymous` (default `false`), `role` (`user_role` enum: `'user'` | `'admin'`, default `'user'`), `email_verified_at`, timestamps. Indexes: GIN `gin_trgm_ops` on `email` (admin substring search) and a unique `(provider, provider_id)`. Anonymous users get the synthetic email `anon-<uuid>@anonymous.knowtis.local`.
- **`sessions`** — `id` (uuid PK), `user_id` (FK), `family_id` (uuid, groups rotated tokens), `refresh_token_hash`, `rotated_at`, `user_agent`, `ip_address`, `expires_at`, `created_at`. Indexes: `user_id`, `family_id`, `refresh_token_hash` (unique), `rotated_at` (no query uses it now that pruning is per family).
- **`email_verification_tokens`** — `id` (uuid PK), `user_id` (FK), `token_hash`, `expires_at` (link, 24h), `code_hash`, `code_expires_at` (code, 15min), `attempts` (int, default `0`, capped at `VERIFICATION_CODE_MAX_ATTEMPTS`), `created_at`
- **`password_reset_tokens`** — `id` (uuid PK), `user_id` (FK), `token_hash`, `expires_at`, `created_at`

All FKs cascade on delete. Token tables are indexed on `user_id` and `token_hash`.

> After schema changes, run `pnpm db:generate && pnpm db:migrate:run` (never `db:push` against shared DBs — see [MIGRATIONS.md](MIGRATIONS.md)).

---

## Frontend Integration

- **`@jovandyaz/auth`** — Browser-safe types, errors, password validation
- **`@jovandyaz/auth-react`** — Store, hooks, provider, token storage, Zod schemas
- **`@knowtis/api-client`** — HTTP client with automatic 401 → token refresh

`@jovandyaz/auth-react` is decoupled from any HTTP client via the `AuthApiAdapter` interface. The adapter is implemented in `apps/notes/src/auth/auth-api-adapter.ts`.

Token storage: access token **in-memory only**, refresh token in **HttpOnly cookie** (set by the backend, not accessible from JS). The iOS app has no cookie and keeps it in the [Keychain](#the-session-in-the-ios-app). On rehydration the persisted store only keeps `isLoading` true for a previously authenticated user; the silent refresh that validates the cookie is run by `useSessionManager` (mounted in `AppProviders`), which also refreshes proactively before `exp` and when the tab becomes visible again. Anonymous sessions are intentionally excluded from all three: they receive the same 15-minute access token and refresh cookie as registered users, but the session manager's only recovery from a failed refresh is `logout()`, so the notes app instead refreshes them on demand from the API client's `401` handler (falling back to a fresh anonymous identity) and an idle anonymous session is allowed to expire.

Automatic token refresh is handled by `HttpClient` in `@knowtis/api-client`: on 401 → refresh callback (sends cookie via `credentials: 'include'`, or the Keychain token in the body on iOS) → retry request. Wired via `httpClient.setRefreshTokenCallback()` in the adapter.

> Package APIs: [`@jovandyaz/auth-react` README](../packages/auth-react/README.md).

| Page                 | Route                                                                                                                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LoginPage`          | `/login`                                                                                                                                                                                     |
| `RegisterPage`       | `/register`                                                                                                                                                                                  |
| `ForgotPasswordPage` | `/forgot-password`                                                                                                                                                                           |
| `ResetPasswordPage`  | `/reset-password?token=...`                                                                                                                                                                  |
| `VerifyEmailPage`    | `/verify-email?token=...` — signed-out visitors only; a signed-in account is redirected to the dashboard and offered the code dialog (see [Verifying from the app](#verifying-from-the-app)) |

### Session ownership

A browser or an installed app holds one refresh credential, and refresh, login, register, logout and guest creation all replace or end it. They run one at a time, in the order they were asked for, under `withSessionLock` (`libs/api-client/src/lib/session-refresh.ts`). The queue is in memory and always on; where the Web Locks API exists, the `knowtis-auth-refresh` lock extends it to the browser's other tabs, and an operation the browser denies that lock runs without it. The lock is not re-entrant, so code that already holds it calls `rotateSessionTokens`, `replaceSession` and `createAnonymousSession`, which take none.

- **A new owner wins.** Login, register, logout and guest creation each count as a change of owner. A refresh, a logout or the replacement of a refused guest that waited behind one gives up as `unavailable` (`withSameSessionOwner`), so it never touches the new session's token. That counter sees one tab only. Login and register therefore persist the user before they free the lock. A logout or the replacement of a refused guest that waited checks the persisted user again (`watchOtherTabs`), and if another tab signed in meanwhile it leaves that tab's cookie alone. A tab that is still opening takes the persisted user as its own (`adoptPersistedUser`), and it tries the credential of a known user before it creates a guest over it.
- **The token names the owner.** After a refresh, `followTokenOwner` (`apps/notes/src/auth/session-owner.ts`) compares the token's `sub` with the user on screen, or with the stored guest when there is none. If they differ, the app shows whoever `/auth/me` names. A web tab that showed someone else then reloads, unless the browser stores nothing and the reload would repeat itself, and the request that asked for the refresh fails instead of going out as another user. A tab that showed nobody, and the iOS app, go on without a reload. The proof that moves a guest's notes carries the token's `sub` as well.
- **Nothing waits forever.** Requests under the lock skip the 401 handler, which would wait for that same lock. The requests of one operation share a 30-second deadline, except a web refresh and the revoke of a logout, which have 10 seconds each. A web refresh that gets no answer, for whatever reason, is sent once more under the same hold: its cookie may already be spent, but the API accepts a spent one for 30 seconds. It is not repeated when the second attempt could end after them, as in a tab that was suspended, because the API would take the cookie for a stolen one. If no attempt is answered, the refresh is `unavailable`. A tab that the browser suspends while it holds the Web Lock can still delay the others.
- **Logout signs out first.** `useLogout` and `performSessionLogout` sign the UI out before any request. A session the API refuses ends through `performSessionLogout` too, whether a request or a socket notices, and those that notice together share one logout. The refreshes that boot (`runInitAuth`) and `useSessionManager` run are the exception: when the API refuses one, they sign the store out directly and send no logout. `authApi.logout()` never rejects. Under the lock it reads the token, deletes it from the device and asks the server to revoke it. A guest's credential is left alone, since a guest has no other, and a tab that learns of a logout from another tab makes no server call. A guest's tab stays where it is. An account's tab only drops its access token from memory and opens the login page. It stores nothing, because a suspended tab learns of the logout late, maybe after another tab signed in and before it can read that login from storage. If an account is signed in by then, the login page sends the tab on to its dashboard. The login page replaces the one the user leaves, so Back cannot bring it back from the browser's cache with the account and its token still in memory. The log out buttons (`useSignOut`) reload instead when the stored user is not the one on screen. That happens when two tabs had the login page open and each signed in with its own account: the browser holds only the second session, and logging out from the first tab would end it.
- **A sign-out is never undone.** The logout may wait behind another operation, and the app can die or the page reload meanwhile. So `authApi.logout()` first writes `knowtis-signed-out` to `localStorage` (`requestSignOut`). While it is there no refresh is sent, a refresh that was already running fails, and the iOS app purges the Keychain at its next launch. It goes once this device cannot use the credential (the phone deleted its token or can no longer read it, or the server cleared the cookie), or once a login, a register or a new guest replaces it.
- **The page waits for the logout.** The server's answer clears the cookie, so the app redirects to the login only when the answer has arrived, or after 10 seconds without one. Those start when the request is sent, so a logout that waits behind another operation takes longer. If the session changed hands while it waited, no revoke is sent and the app redirects without one. The timeout and a closed page both cut the request, so a late answer never clears the cookie of the next session. That is why the request is not `keepalive`: Chromium and WebKit do not abort those. The cost is that a page closed before the request leaves does not revoke the session on the server; this browser still does not reopen it.
- **A guest's notes move or the login fails.** Before `login` and `register`, a guest without an access token refreshes to get the proof the migration needs. A rejected refresh lets the login go on without the notes; an `unavailable` one fails it, so the guest's credential is not replaced. Nothing that fails before the credentials are sent, not even a `4xx`, is shown as the answer to them. The app never retries a `503` by itself, because login allows 5 attempts per 15 minutes. When `register` answers `503` the account may exist, so the page says to try signing in, which also moves a guest's notes. A second sign-up would get `409`.

`classifyRefreshFailure` reads a failed refresh as `rejected` on `400`, `401` or `403`, which ends the session (a guest gets a new one), and as `unavailable` on anything else, which keeps it.

### The session in the iOS app

The refresh token lives in the Keychain (`apps/notes/src/native/keychain-refresh-token-vault.ts`), and a refresh resolves only once the rotated token is stored. If the app dies or the Keychain refuses the write first, the previous token is still there, and the next refresh presents it and [recovers](#token-refresh).

- **Clearing takes proof.** A refused refresh deletes the token only when the response carries one of the API's auth error codes (`AuthErrorCodes`). A bare `400`, `401` or `403` may come from a proxy and counts as `unavailable`.
- **Reinstalls.** Keychain items outlive an uninstall and `UserDefaults` does not, so the marker `knowtis-launched` lives there, through `@capacitor/preferences`. While it is missing, `purgeVaultOnFirstLaunch` deletes whatever the Keychain holds before the first read or write. Builds from before this marker kept theirs in `localStorage`, so the first update from one signs the app out: an account signs in again, and a guest who did not sign in on the old build loses the notes.
- **A logout the app did not finish.** While `knowtis-signed-out` is stored, the first use of the vault in a new process removes the marker and purges the token, so a token the Keychain refuses to delete stays unreadable even if iOS then clears `localStorage`. That can be the token of a new login: if the app dies after a login wrote it to the Keychain and before `replaceSession` cleared the sign-out, the user has to sign in again.
- **A logout the Keychain refused.** Clearing the vault removes the marker, deletes the token and sets the marker again. If the delete fails or the app dies halfway, the marker stays missing. Every read then tries the delete again and returns no token, even while the Keychain keeps refusing. The next login or guest overwrites that token and sets the marker, so the new session survives a relaunch.
- **Web storage cleared by iOS.** The WebView's `localStorage` can disappear while the app is installed, and the stored identity with it. When the app opens without one and the Keychain has a token, `initAnonymousSession` refreshes and restores the guest or the account that `/auth/me` names. If either call is `unavailable` it creates no guest, and the next navigation tries again.

---

## Packages

Three published packages, each with its own README for the exported API:

| Package                                                       | Role                                                                                                                           |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| [`@jovandyaz/auth`](../packages/auth/README.md)               | Browser-safe types, errors, password rules; `@jovandyaz/auth/server` adds value objects, `hashToken`, events, expiry constants |
| [`@jovandyaz/auth-react`](../packages/auth-react/README.md)   | Store, hooks, provider, token storage, `useSessionManager`, Zod schema factories; no HTTP of its own                           |
| [`@jovandyaz/auth-nestjs`](../packages/auth-nestjs/README.md) | `AuthNestjsModule.registerAsync()`, handlers, `JwtStrategy`/`LocalStrategy`, guards, decorators, `AUTH_ERROR_STATUS_MAP`       |

### How the app connects them

Backend (`apps/api/src/modules/auth`):

```
AuthSessionController / AuthAccountController
  → inject Handlers from @jovandyaz/auth-nestjs
    → Handlers depend on Ports (USER_REPOSITORY, SESSION_REPOSITORY, TOKEN_SERVICE, PASSWORD_HASHER, ...)
      ← apps/api/src/modules/auth/infrastructure implements the Ports (Drizzle repos, JwtTokenService, BcryptPasswordHasher)
```

`AuthModule` calls `AuthNestjsModule.registerAsync()` with the Drizzle repositories, `JwtTokenService`, `BcryptPasswordHasher`, `AuthEmailService` from `@jovandyaz/email-nestjs` (`useExistingEmailService: true`), and a factory that reads `TOKEN_HASH_KEY`, the JWT secrets/TTLs and `OAUTH_JWKS` (for `additionalPublicKeys`) from the injected, validated `ConfigService` at boot. Anonymous sessions (`AnonymousAuthService`) and the cleanup cron live in the app, not in the packages.

`JwtAuthGuard` is **not** a global guard. The module provides it and each controller opts in with `@UseGuards(JwtAuthGuard)`, marking open routes `@Public()`. The only `APP_GUARD`s in the API are the throttler (`ThrottlingModule`) and `McpScopeGuard` (`McpModule`).

Frontend (`apps/notes`):

```
<AuthProvider api={adapter} tokenStorage store>   apps/notes/src/providers/AppProviders.tsx
  adapter = auth-api-adapter.ts → IHttpClient (@knowtis/api-client) → REST API
  useSessionManager()            bootstrap refresh; pre-expiry refresh and visibility resume while an account is signed in
  Components → useLogin(), useAuth(), ...
  HttpClient handles 401 → refresh callback → retry (transparent)
```

### Design decisions

- **`auth/server` subpath** — server-only exports are explicit; the main entry is always browser-safe.
- **`AuthApiAdapter` interface** — decouples the React hooks from the HTTP implementation.
- **In-memory access tokens, HttpOnly refresh cookie** — on the web, the token JS can read is short-lived; the long-lived one is never exposed to scripts. Cookie details in [Security](#security). The iOS app trades that away, see [ADR 0005](adr/0005-native-clients-carry-the-refresh-token-in-the-body.md).
- **Port interfaces in `auth-nestjs`** — implementations live in the consuming app, not the package.
- **Two `PasswordHasher` contracts** — `@jovandyaz/auth/server` returns plain promises (utility); `@jovandyaz/auth-nestjs` returns `Result<_, AuthDomainError>` (use-case boundary). Intentionally different.
- **Optional email ports** — the module boots without `emailService` / token repositories, so a deployment can run without email features.
- **`tokenHashKey` is a factory option, not a port** — every consumer hashes the same way and only the key differs per deployment; the module builds `TokenHasher` from it and fails at boot if the key is not 32 bytes.

---

## Domain Events

Auth operations emit events via NestJS `EventEmitter2`, logged by `AuthAuditListener`.

| Event                                                                  | Emitted by                                           |
| ---------------------------------------------------------------------- | ---------------------------------------------------- |
| `auth.register`                                                        | RegisterUserHandler                                  |
| `auth.login` / `auth.login.failed`                                     | LoginUserHandler                                     |
| `auth.token.refresh`                                                   | RefreshTokensHandler                                 |
| `auth.logout`                                                          | LogoutUserHandler                                    |
| `auth.password.reset.requested` / `auth.password.reset.completed`      | ForgotPassword / ResetPasswordHandler                |
| `auth.email.verified` (`source`: `code` \| `link` \| `password_reset`) | VerifyEmailCode / VerifyEmail / ResetPasswordHandler |

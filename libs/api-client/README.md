# @knowtis/api-client

The frontend's HTTP/WebSocket layer: a shared `HttpClient` with automatic token refresh, typed REST adapters per domain, and the streaming clients for AI and the copilot agent. Every call from `apps/notes`, `apps/backoffice` and the `libs/data-access/*` hooks to the API goes through here.

## Features

- **`HttpClient`** — `fetch` wrapper that injects the `Authorization: Bearer` token, sends `credentials: 'include'` (for the refresh cookie: `rid` for notes, `rid_bo` for backoffice; see `apps/api/src/modules/auth/utils/cookie.utils.ts`), and on a `401` runs a refresh callback then retries the request once. Surfaces typed `ApiClientError` / `FieldError`.
- **Shared token-refresh policy** — `createTokenRefreshPolicy` deduplicates concurrent refreshes and is reused by both the AI socket and the Hocuspocus collaboration client (single source of truth for refresh timing).
- **WebSocket URL resolution** — `resolveWsBaseUrl` takes `VITE_WS_URL` or derives the WS origin from `VITE_API_URL`. Only a development build falls back to the local API; any other build throws when both are unset, as `DEFAULT_API_CONFIG` does without `VITE_API_URL`.
- **Streaming clients** — `aiClient` (text completion) and `agentClient` (copilot turns: chunks, proposals, HITL commit, web sources) over Socket.IO.
- **Typed REST adapters** — one per domain, all built on the shared `HttpClient`.

## Public API

Exported from [`src/index.ts`](src/index.ts):

| Export                                                                                     | Purpose                                                                                                                                    |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `HttpClient`, `httpClient`, `IHttpClient`                                                  | Core HTTP client (singleton + class) — [http-client.ts](src/lib/http-client.ts)                                                            |
| `ApiClientError`, `FieldError`, `TokenProvider`                                            | Error + auth types; an `ApiClientError` carries the server's `status`, `code`, `details` (such as a refusal's `reason`) and `retryAfterMs` |
| `isEmailNotVerifiedError`, `isAnonymousNoteLimitError`, `retryAfterMsOf`                   | Error predicates: 403 with the email-not-verified code; 403 with the guest-note-limit code; server-named `Retry-After` wait in ms          |
| `refreshSessionTokens`                                                                     | Single-flight `/auth/refresh` under the session lock — [session-refresh.ts](src/lib/session-refresh.ts)                                    |
| `rotateSessionTokens`, `ConfirmSessionOwner`                                               | The bare `/auth/refresh`, for a caller that holds the session lock; the callback gets the new access token first and can refuse it         |
| `withSessionLock`, `withSameSessionOwner`, `markSessionOwnerChange`                        | One operation at a time on the session credential, across tabs with Web Locks; the second gives up if the session changed hands            |
| `SessionRequest`                                                                           | What a locked operation gets for its requests: `skipAuth` and a 30 s deadline they share; a cookie refresh has 10 s per attempt instead    |
| `replaceSession`                                                                           | Makes a login, a register or a new guest the session of the device; needs the session lock                                                 |
| `requestSignOut`, `isSignOutRequested`, `settleSignOut`                                    | Keep a session the user left from being refreshed again, across reloads — [sign-out-request.ts](src/lib/sign-out-request.ts)               |
| `classifyRefreshFailure`, `RefreshFailure`                                                 | `rejected` (400/401/403: drop the identity) vs `unavailable` (keep it) — [refresh-failure.ts](src/lib/refresh-failure.ts)                  |
| `createTokenRefreshPolicy`, `TokenRefreshPolicy`, `TokenRefreshHandlers`, `RefreshOutcome` | Shared 401-refresh policy — [token-refresh-policy.ts](src/lib/token-refresh-policy.ts)                                                     |
| `resolveWsBaseUrl`                                                                         | WS origin from `VITE_WS_URL` or `VITE_API_URL` — [ws-url.ts](src/lib/ws-url.ts)                                                            |
| `aiClient`, `AIClient`                                                                     | AI text streaming over Socket.IO                                                                                                           |
| `agentClient`, `AgentClient`                                                               | Copilot agent streaming (chunks/proposals/committed/web sources)                                                                           |
| `notesApi`                                                                                 | Notes CRUD + collaborators/sharing                                                                                                         |
| `organizationApi`                                                                          | AI organization suggestions (`/ai/organization/suggest`)                                                                                   |
| `tagsApi`                                                                                  | Tag catalog read/update                                                                                                                    |
| `oauthApi`                                                                                 | Hosted OAuth consent screen transport for MCP clients                                                                                      |
| `usersApi`                                                                                 | Profile read/update                                                                                                                        |
| `artifactsApi`                                                                             | Flashcards / quizzes / summaries generation + review                                                                                       |
| `imagesApi`                                                                                | Editor image upload, and import of a pasted image URL into the note                                                                        |
| `mcpKeysApi`                                                                               | MCP API key management                                                                                                                     |
| `aiModelsApi`                                                                              | Copilot model catalog (`/ai/models`) + user model preferences (`getPreferences` / `updatePreferences` over `/ai/preferences`)              |
| `aiKeysApi`                                                                                | BYOK per-user provider keys                                                                                                                |
| `conversationsApi`                                                                         | Copilot conversation list, transcript, rename and delete (`/agent/conversations`)                                                          |
| `memoriesApi`                                                                              | Copilot long-term memories: list, edit, forget one, forget all (`/agent/memories`)                                                         |

Plus exported types (`NoteWithAccess`, `NoteDetail`, `AgentStreamHandle`, `UserProfile`, `McpApiKey`, ...) — see `src/index.ts`.

## Token refresh flow

```
request → 401 → HttpClient runs refresh callback (POST /auth/refresh, cookie sent via credentials:'include')
        → on success: retry original request once
        → rejected: the callback opens a new session and the request is retried (a guest), or resolves null and the request fails with 401 (an account)
        → unavailable: the request fails with that error and the session is kept
```

The refresh callback is wired in `apps/notes` via `httpClient.setRefreshTokenCallback()`, and `createTokenRefreshPolicy` is shared with the AI socket and Hocuspocus so all three refresh through one coordinated path. See [docs/AUTH.md](../../docs/AUTH.md) and [docs/AI.md](../../docs/AI.md).

## Project structure

```
src/
├── lib/
│   ├── http-client.ts            # HttpClient + 401 refresh/retry
│   ├── token-refresh-policy.ts   # createTokenRefreshPolicy (shared)
│   ├── ws-url.ts                 # resolveWsBaseUrl + deriveWsBaseUrl
│   ├── ai.client.ts              # aiClient (text streaming)
│   ├── agent.client.ts           # agentClient (copilot turns)
│   ├── session-refresh.ts        # refreshSessionTokens + withSessionLock
│   ├── sign-out-request.ts       # requestSignOut + isSignOutRequested + settleSignOut
│   ├── refresh-failure.ts        # classifyRefreshFailure
│   ├── retry-after.ts            # parseRetryAfterMs + RETRY_AFTER_HEADER (internal)
│   ├── notes.api.ts  users.api.ts  artifacts.api.ts
│   ├── images.api.ts  mcp-keys.api.ts  oauth.api.ts
│   ├── organization.api.ts  tags.api.ts
│   ├── ai-models.api.ts  ai-keys.api.ts
│   └── config.ts                 # DEFAULT_API_CONFIG from VITE_API_URL (internal)
└── index.ts                      # Public API
```

## Testing

Source-only Nx library (no build target). Project name `@knowtis/api-client`; the `test` target uses the legacy `@nx/vite:test` executor.

```bash
nx test @knowtis/api-client
nx lint @knowtis/api-client
```

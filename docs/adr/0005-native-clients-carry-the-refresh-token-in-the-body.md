# ADR 0005: Native clients carry the refresh token in the body

- **Status:** Proposed
- **Date:** 2026-12-21
- **Scope:** the auth module in `apps/api/src/modules/auth/` (`utils/native-client.ts` and the four routes in [AUTH.md](../AUTH.md#native-clients)), the refresh transport in `libs/api-client`, and the Keychain vault in `apps/notes/src/native/`. The owner accepts or rejects this record in the auth review; until then it is a proposal.

## Context

The repository's review rule in `.coderabbit.yaml` says refresh tokens must use HttpOnly cookies, and the web app follows it: the API sets the `rid` cookie and never returns the refresh token in a body.

The Capacitor iOS app cannot use that cookie. Its WKWebView loads the bundle from `capacitor://localhost`, a different site from the API, so the cookie the API sets is third-party there and is not stored or sent reliably. Without another way to keep the session, the app would ask for a login on every launch.

## Decision

The API returns the refresh token in the response body, and reads it from the request body, only for a native request: `X-Knowtis-Client: ios` and `Origin: capacitor://localhost` must arrive together, both exact (no trimming or case folding). The browser sets `Origin` itself, so a web page that sends the header still gets the web flow. Detail and routes: [AUTH.md, Native clients](../AUTH.md#native-clients).

- The app stores the refresh token only in the iOS Keychain, through a native plugin. The access token stays in memory.
- A native session lives 30 days idle, renewed by each refresh, and 90 days from the start of its family.
- Each refresh rotates the token, and reuse of a rotated token is detected as before.
- Every native auth response carries `Cache-Control: no-store`.
- The web flow does not change: cookie transport, no refresh token in the body, `SESSION_EXPIRY_MS` lifetime.

## Consequences

- Script running in the WebView can ask the plugin for the refresh token, which an HttpOnly cookie would prevent. An XSS in the app therefore reaches a 30 to 90 day credential, not just the access token in memory: the blast radius grows in the app, not on the web.
- The native bundle has no enforced CSP, because the headers in `vercel.json` do not apply to a bundle loaded from `capacitor://localhost`.
- The artifact iframe cannot use the bridge: Capacitor accepts plugin messages only from the trusted main frame (`WebViewDelegationHandler.swift:195`), so [ADR 0004](./0004-render-model-html-on-a-separate-origin.md)'s sandboxed frames cannot reach the Keychain plugin.
- The `.coderabbit.yaml` rule needs a native carve-out once this is accepted; until then it flags the change. This ADR does not edit it.
- Keychain items outlive an uninstall, so the app clears its token on the first launch after an install.

## Options considered

| Option                                      | Assessment                                                                                                                                                       |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Token in the body, Keychain (chosen)** | Works from `capacitor://localhost` with the browser's `fetch`; token at rest in the Keychain; costs the XSS exposure above.                                      |
| B. Cookies through `CapacitorHttp`          | Keeps the HttpOnly rule, but moves requests off the browser's `fetch` and CORS, and the WebSocket and EventSource connections would still not carry that cookie. |
| C. PKCE with Universal Links                | Standard native pattern, with no token reaching script; Universal Links need the paid Apple Developer Program, which the project does not have.                  |

## Revisit when

The project joins the paid Apple Developer Program (option C becomes possible), or the app ships an enforced CSP, which would lower the XSS exposure.

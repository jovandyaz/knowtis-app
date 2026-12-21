# ADR 0005: Native clients carry the refresh token in the body

- **Status:** Proposed
- **Date:** 2026-12-21
- **Scope:** the auth module in `apps/api/src/modules/auth/` (`utils/native-client.ts` and the five routes in [AUTH.md](../AUTH.md#native-clients): login, register, anonymous, refresh and logout), the refresh transport in `libs/api-client`, and the Keychain vault in `apps/notes/src/native/`. The owner accepts or rejects this record in the auth review; until then it is a proposal.

## Context

The repository's review rule in `.coderabbit.yaml` says refresh tokens must use HttpOnly cookies, and the web app follows it: the API sets the `rid` cookie and never returns the refresh token in a body. HttpOnly is a browser control; for a native client the established practice is the operating system's secure storage plus refresh token rotation (RFC 9700 §2.2.2).

The Capacitor iOS app cannot use that cookie. Its WKWebView loads the bundle from `capacitor://localhost`, a different site from the API, so the cookie the API sets is third-party there and is not stored or sent reliably. Without another way to keep the session, the app would ask for a login on every launch.

## Decision

The API returns the refresh token in the response body, and reads it from the request body, only for a native request: `Knowtis-Client: ios` and `Origin: capacitor://localhost` must arrive together, both exact (no trimming or case folding). The browser sets `Origin` itself, so a web page that sends the header still gets the web flow. Detail and routes: [AUTH.md, Native clients](../AUTH.md#native-clients).

- The app persists the refresh token only in the iOS Keychain, through a native plugin. Script still holds it in memory: it arrives in each auth response body, and the auth adapter returns that response, token included, to its callers. The access token stays in memory.
- A registered user's native session lives 30 days idle, renewed by each refresh, and at most 90 days from the start of its family. A guest's native session has the idle window only: a guest has no credential to sign back in with, so the cap would end its identity and, once the guest cleanup runs, delete its notes.
- Each refresh rotates the token, and reuse of a rotated token after a 30-second grace window revokes the token's family.
- Every native auth response carries `Cache-Control: no-store`.
- The web flow does not change: cookie transport, no refresh token in the body, `SESSION_EXPIRY_MS` lifetime.

## Options considered

| Option                                      | Assessment                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Token in the body, Keychain (chosen)** | Works from `capacitor://localhost` with the browser's `fetch`; token at rest in the Keychain; costs the XSS exposure below.                                                                                                                                                                                                                                                         |
| B. Cookies through `CapacitorHttp`          | Keeps the HttpOnly rule in name only: `CapacitorHttp` hands every response header to script, `set-cookie` included (`@capacitor/ios` `HttpRequestHandler.swift:152`). It also moves requests off the browser's `fetch` and CORS, and the WebSocket and EventSource connections would still not carry that cookie.                                                                   |
| C. Authorization code with PKCE             | A private-use URI scheme redirect (RFC 8252 §7.1) needs no paid Apple Developer Program, so that is not the blocker. The blockers are scope, since the API has no authorization endpoint or code exchange, and guests, who have no credential to run an authorization-code flow with. It keeps the token out of script only if a native plugin does the exchange and the refreshes. |

## Consequences

- Script running in the WebView can ask the plugin for the refresh token, which an HttpOnly cookie would prevent. An XSS in the app therefore reaches a 30 to 90 day credential, not just the access token in memory: the blast radius grows in the app, not on the web. A stolen guest token has no 90-day bound: whoever refreshes it at least once every 30 days keeps it.
- `Knowtis-Client` and `Origin` identify the app; they do not authenticate it. A native app is a public client that cannot keep a secret (RFC 8252 §8.4 to §8.6), and any non-browser client can send both values, so anyone holding valid credentials, or none for a guest, can open a session with the native lifetime. That lifetime is all it gains: the native routes read no cookie, so there is no ambient credential to ride.
- A rotated refresh token stays usable for 30 seconds (`REFRESH_TOKEN_GRACE_MS`), so two refreshes racing from one app do not revoke the family. That deviates from strict rotation, which invalidates the previous token at once (RFC 9700 §4.14.2, ASVS 5.0 10.4.5): a token replayed inside the window is not detected. The web has the same window.
- The plugin stores the token with `kSecAttrAccessibleAfterFirstUnlock` (`capacitor-secure-storage-plugin` `Keychain.swift:28`), not a `ThisDeviceOnly` class, so it travels in encrypted backups and device-to-device migration. The plugin offers no option to change it.
- The native bundle has no enforced CSP, because the headers in `vercel.json` do not apply to a bundle loaded from `capacitor://localhost`.
- The artifact iframe cannot use the bridge: Capacitor accepts plugin messages only from the trusted main frame (`WebViewDelegationHandler.swift:195`), so [ADR 0004](./0004-render-model-html-on-a-separate-origin.md)'s sandboxed frames cannot reach the Keychain plugin.
- The `.coderabbit.yaml` rule needs a native carve-out. It lands in the same change that marks this record Accepted, so the rule and the code never disagree on `main`; until then the rule flags the change. This ADR does not edit it.
- Keychain items outlive an uninstall, so the app clears its token on the first launch after an install.

## Revisit when

- The refresh token must stop reaching script. Two designs do that: rotation in native code, a small plugin that reads the Keychain, calls `/auth/refresh` and returns only the access token; or DPoP (RFC 9449) with a non-extractable key, which sender-constrains the token as RFC 9700 §2.2.2 and the first-party apps draft (§9.5) prefer. Either removes the XSS consequence this record accepts.
- The app ships an enforced CSP, which would lower the XSS exposure.
- The API gains an authorization endpoint for another reason, which removes most of option C's cost.

## Sources

Checked 2026-12-21.

- RFC 9700, OAuth 2.0 Security Best Current Practice: §2.2.2, refresh tokens for public clients must be sender-constrained or rotated, met here by rotation with family revocation; §4.14.2, strict rotation, from which the grace window deviates.
- RFC 6749 §5.1: `Cache-Control: no-store` on token responses, met on every native route.
- RFC 8252, OAuth 2.0 for Native Apps: §7.1, private-use URI scheme redirects; §8.4 to §8.6, native apps are public clients. It does not apply directly, since there is no authorization request to a separate server.
- OWASP ASVS 5.0: 10.4.5 (L1), rotation accepted for L1 and L2 applications provided each refresh token is invalidated after use, which the grace window relaxes; 10.4.8 (L2), absolute refresh token expiration, met for registered native sessions and not for guests or the web.
- IETF draft-ietf-oauth-first-party-apps-04, OAuth 2.0 for First-Party Applications: §9.1 lets a first-party app collect credentials itself; §9.5 says its tokens SHOULD be sender-constrained, the one recommendation this design does not follow.

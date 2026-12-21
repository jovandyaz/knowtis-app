# Sharing acceptance

`notes-e2e` exercises the sharing API and production Notes bundle with Chromium,
two independent API processes, PostgreSQL 16 and Redis 7. It uses the real login,
anonymous-session, cookie, JWT, authorization and Hocuspocus paths. Test accounts
are verified in the disposable database and verification stays enabled. Rate
limiting is switched off for the two API processes with
`RATE_LIMITING_ENABLED=false`: one automated client on one IP would otherwise
spend the ten-per-minute refresh budget in a few page loads. The guard itself is
pinned by `throttling.module.spec.ts` and the production login budget by the
post-deploy check in DEPLOYMENT.md. They also run with
`IMAGE_IMPORT_ALLOWED_IPS=127.0.0.1`, so an image import may fetch from the image
server a test starts on loopback; production refuses to boot with it set.

## Accessibility

`accessibility.spec.ts` runs axe with the WCAG A and AA rules over the critical surfaces, on mobile, desktop and desktop in dark mode. Serious and critical violations fail the run. Lesser ones are attached to the Playwright report.

## Artifact sandbox canary

`sandbox-canary.spec.ts` is the only spec that also runs in Firefox and WebKit. Setup builds `artifact-sandbox` for the loopback notes origin and serves it on `http://localhost:4373`, another site from the notes preview, with the header rules read from `apps/artifact-sandbox/vercel.json` and `https://knowtis.app` in each `frame-ancestors` replaced by that origin; setup fails when a policy lacks `https://knowtis.app` or `capacitor://localhost`. The spec's host page (`apps/notes-e2e/support/sandbox-host/`) mounts the real `SandboxedHtmlFrame` and is built into the Notes bundle under `/__e2e__/sandbox-host/`, because Chromium refuses to let a page fulfilled by `page.route` frame a loopback origin. Each attack runs against a loopback listener that counts TCP connections, HTTP requests and UDP packets; the resource-hint cases also read Chromium's net log and Firefox's `MOZ_LOG` for DNS lookups. The WebRTC probes each get a STUN listener of their own, and a peer connection from the host page proves the listeners can hear one. Open residual risks from ADR 0004 (an unreported navigation to another origin in Firefox and WebKit, the unrecognised `webrtc` directive, and `setHTML`, which WebKit lacks) are per-engine expectations, so a browser that changes them fails the run. The navigation guard reports a load only once its question to the written document goes unanswered, after `SANDBOX_PROBE_TIMEOUT_MS`, so a case that expects no report waits that long beyond its settle time. Chromium runs the sandboxed child in a process of its own only in its full build, where the write's load can reach the shim after the loader's confirmation; the Chromium project runs there by default (see below).

## Run locally

Use the repository's Node 24 and pnpm versions, with Docker running:

```sh
pnpm exec playwright install --with-deps chromium firefox webkit
NX_DAEMON=false NX_ISOLATE_PLUGINS=false pnpm nx e2e notes-e2e
```

The Chromium project runs the full Chromium build (`channel: 'chromium'`), not the headless shell, because only the full build gives the sandboxed child a process of its own, as Chrome does. An installed Chrome can be selected with `SHARING_E2E_BROWSER_CHANNEL=chrome`.
The target does not accept cached success or an empty test selection. It stops
after the first failure and does not retry failed tests or sharing mutations.
One worker shares four HTTP-authenticated test accounts and one real anonymous
session. Every scenario creates a separate note. Browser routes used for an
intentional failure are removed in `finally` blocks.

Setup checks that ports 3373, 3374, 4273, 4373, 5573 and 6573 are free before doing work.
It rejects local dotenv files in the workspace root and API, Notes, E2E and
artifact sandbox project directories, and disables Nx dotenv loading for child tasks. Example
files are allowed; local files are never renamed, removed or read by the guard.
It creates a uniquely named Compose project, generates disposable authentication
secrets, migrates its own database, seeds the `ai_enabled` flag before the API boots
(the API caches it for 30 s, so a flip later is invisible to the first tests), builds API and Notes in production mode
without reading the Nx cache, and serves the built frontend with Vite preview.
The Notes build target hashes the `VITE_*` variables Vite inlines, so the
loopback bundle this harness builds occupies its own cache entry and can neither
replace nor be served a normal production build. The build explicitly selects
WebSocket collaboration; browser assertions confirm connections to both APIs.
The API runs with test-mode cookie settings for loopback HTTP. Normal guards,
session validation and authorization remain active. No existing development
server, database, environment file or production credential is reused.

Teardown stops only the child process groups and Compose project created by this
run. An occupied port fails setup; the harness never kills an unrelated process.
Run the target in an isolated worktree because its production build writes `dist`.

## Scenarios and evidence

- Owner adds a viewer, promotes and demotes access while the recipient keeps the
  editor open, then revokes access. Native Hocuspocus clients attempt writes beyond
  readonly UI controls and verify accepted traffic before the reduction.
- Link rotation invalidates the old REST URL and handshake, closes old-link
  sessions, preserves direct editor access, and reduces a direct viewer's former
  link-based editing permission. Pausing and resuming preserves only the new link.
- The existing shared-note artifact-list boundary is read with an empty fixture;
  no artifact generation, study workflow or download is exercised.
- A browser loses the rotation response after the real HTTP request commits.
  Reconciliation shows the current link and does not issue a second rotation.
- Redis is stopped in the owned Compose project while two API processes continue
  reading PostgreSQL. PostgreSQL is separately paused to stall actual authority
  reads; expired sessions cannot revive after the database resumes. New authorized
  sessions must recover.
- An image pasted from a site on `127.0.0.1` is fetched and type-checked by the
  real API, identified by its importer `User-Agent`. The harness has no Blob store
  token, so storing it fails; the browser then receives the answer an API with a
  Blob store gives, and the note saved by the API must hold the stored URL. An
  image the API cannot fetch (`fetch_failed`), and a file served as `image/png`
  whose bytes are not an image (`unsupported_type`), each become a link to their
  original URL with one toast, with no route stubbed.
- English desktop and Spanish mobile runs preserve drafts and the mounted editor
  through a temporary access-refetch failure, retry successfully, and check focus,
  dialog bounds and unhandled browser errors.

Timing begins before the fault command or mutation. Attachments separately report
document closure, the last received update, server acknowledgements accepting
updates, and application of guest keys in authorized replicas, with a five-second
acceptance bound. Server acknowledgement receipt is an upper bound on application
time; it is not direct server Y.Doc instrumentation. The API integration suite
provides that additional instrumentation. Active traffic and positive round trips
prevent disconnected observers from certifying rejection. These are measurements
on healthy test processes, not an instantaneous
revocation guarantee or an acknowledgement from every production session.
Previously downloaded content and already accepted edits cannot be recalled.
Browser network failures and Docker pause/stop are controlled test faults; they do
not cover every production partition or a blocked JavaScript event loop.

The HTML report persists success screenshots and timing attachments under
`dist/.playwright/apps/notes-e2e/report`. Playwright writes failure traces under
`dist/.playwright/apps/notes-e2e`. Private service logs live under
`dist/.playwright/sharing-runtime`; inspect them locally when setup fails. Traces
can contain disposable test-session credentials. CI retains the Playwright
evidence for seven days and does not upload the private service-log directory.

## Technical references

The harness follows the installed Nx 22.3.3 Playwright generator and executor,
with explicit uncached execution and an independently managed runtime:
[Nx Playwright](https://nx.dev/technologies/test-tools/playwright/introduction),
[Playwright fixtures](https://playwright.dev/docs/test-fixtures),
[authentication](https://playwright.dev/docs/auth),
[global setup and teardown](https://playwright.dev/docs/test-global-setup-teardown),
[Docker Compose pause](https://docs.docker.com/reference/cli/docker/compose/pause/),
and [Hocuspocus provider configuration](https://tiptap.dev/docs/hocuspocus/provider/configuration).
The [provider event API](https://tiptap.dev/docs/hocuspocus/provider/events) and
installed 4.1.0 implementation determine the native message observer: it binds
to the document provider after construction, avoiding transport callbacks with
a different payload.

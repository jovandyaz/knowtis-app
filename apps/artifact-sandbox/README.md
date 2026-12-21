# Artifact sandbox

Static pages that render untrusted, model-generated HTML artifacts away from the app, served from their own site (`https://knowtis-usercontent.vercel.app` in production). The notes app embeds `<sandbox origin>/v1/frame.html`, the shim. The shim renders each artifact in a nested `sandbox` iframe that loads a child page (`v1/child.html`, or `v1/scriptless.html` with scripts off) and whose origin is opaque, so the artifact reaches no cookie, storage, token, app DOM or API. No page holds secrets, makes a network request of its own or uses a framework. An artifact's scripts are not entirely cut off: `connect-src 'none'` blocks `fetch`, XHR, WebSocket and beacons but neither WebRTC nor resource hints, which a prelude in scripted renders contains as a best-effort blocklist without closing them ([ADR 0004](../../docs/adr/0004-render-model-html-on-a-separate-origin.md), residual risks). Design and threat model: [ADR 0004](../../docs/adr/0004-render-model-html-on-a-separate-origin.md).

## Protocol

Types and limits live in `@knowtis/shared-types` (`packages/shared/types/src/lib/artifact-sandbox.types.ts`).

1. The app embeds the shim:

   ```html
   <iframe
     src="${VITE_ARTIFACT_SANDBOX_ORIGIN}/v1/frame.html"
     sandbox="allow-scripts allow-same-origin"
     allow=""
     referrerpolicy="no-referrer"
     loading="lazy"
     title="…"
   ></iframe>
   ```

2. Once that iframe has loaded, the app connects by transferring one end of a `MessageChannel`, addressed to the exact sandbox origin:

   ```ts
   const { port1, port2 } = new MessageChannel();
   port1.onmessage = (event) => handle(event.data); // SandboxFrameMessage
   const connect: SandboxConnectMessage = {
     type: SANDBOX_CONNECT_MESSAGE_TYPE,
     version: SANDBOX_PROTOCOL_VERSION,
   };
   iframe.contentWindow.postMessage(connect, sandboxOrigin, [port2]);
   ```

   The shim takes the first connect that comes from its parent window, from an origin in `VITE_ARTIFACT_PARENT_ORIGINS`, at the current protocol version and with exactly one port. It ignores every other connect, including any later one.

3. The shim answers `{ type: 'ready' }` on the port, once. From then on both sides talk only over the port.

| Direction  | Message                                              | Meaning                                                                                                                                                     |
| ---------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| app → shim | `{ type: 'render', sequence, html, scriptsEnabled }` | Replace whatever is shown with this artifact. Send it again, with a new `sequence`, for each streamed update.                                               |
| app → shim | `{ type: 'stop' }`                                   | Remove the artifact.                                                                                                                                        |
| shim → app | `{ type: 'ready' }`                                  | Sent once per connection; `render` may follow. The artifact's own `ready` is not forwarded.                                                                 |
| shim → app | `{ type: 'resize', height, sequence }`               | The artifact's document height in px, rounded up and clamped to `SANDBOX_MAX_HEIGHT_PX`.                                                                    |
| shim → app | `{ type: 'error', message, sequence }`               | An uncaught error in the artifact, at most 500 characters.                                                                                                  |
| shim → app | `{ type: 'error', message }`                         | A message the shim refused.                                                                                                                                 |
| shim → app | `{ type: 'uncontained', message, sequence }`         | The containment prelude failed, so the artifact's scripts were blocked; `message` says why, in at most 500 characters. The app shows an error in its place. |
| shim → app | `{ type: 'navigated-away', sequence }`               | The artifact tried to leave its frame and was removed. The app shows the warning.                                                                           |

The shim echoes the `sequence` of the render each report is about, so the app can ignore a report about a render it has since replaced.

How the shim renders:

- Each `render` creates a fresh child `<iframe sandbox="allow-scripts">` that loads a child page from the sandbox origin: `/v1/child.html` when `scriptsEnabled`, `/v1/scriptless.html` when not. No child is ever granted same-origin, forms, popups, modals, downloads, pointer lock or top navigation. The child is loaded by URL rather than `srcdoc` because Chromium makes a `srcdoc` child inherit the shim's CSP, whose `script-src 'self'` would block every artifact script and inline style.
- Both child pages (`public/v1/`, copied to the build as is) are the same file: one inline loader. It accepts the first `{ type: 'knowtis-sandbox:document', version: 1, html }` message whose source is its parent and that transfers exactly one port, stops listening, and replaces itself with `html` through `document.open()`, `write()` and `close()`. Before writing it drops every `<link>` whose `rel` names a resource hint (`dns-prefetch`, `preconnect`, `prefetch`, `prerender`, `preload`, `modulepreload`; case-insensitive, token by token), every `<iframe>`, `<frame>`, `<object>` and `<embed>`, every declarative shadow root, every `<meta http-equiv="refresh">` (case-insensitive), in templates too, and every `<noscript>`, parsing with `DOMParser` and serializing until a pass changes nothing, since serializing can turn markup into new elements. The parser drops a newline right after a `<pre>`, `<textarea>` or `<listing>` start tag and serializing does not put it back, so each pass doubles a leading newline in those HTML elements and the text a browser shows stays the same. Markup that still changes after four passes is not written: the loader writes a blank document instead and, after its confirmation, posts `{ type: 'error', message }` on the port, which the shim relays to the app. Both child pages also send `X-DNS-Prefetch-Control: off`, without which Firefox resolves the hosts of plain links and of hints a script adds. It ignores every other message. Once the written document has loaded, the loader posts `{ type: 'knowtis-sandbox:written' }` on that port. Before writing it also listens on the port and answers every message there with `{ type: 'knowtis-sandbox:alive' }`, reading nothing from it: the navigation guard's question (below). It adds a listener rather than setting `onmessage`, which a handler the runtime set would replace; `document.open()` keeps it, since it removes only the document's and the window's listeners. Before writing it puts the port on `window.knowtisSandboxPort` (`RUNTIME_PORT_PROPERTY` in `src/inject-csp.ts`), which the frame runtime, the written document's first script, takes and deletes before any artifact script runs; the loader deletes it again after writing, for a render without the runtime. It takes its references to `addEventListener`, `setTimeout`, `Reflect.apply`, the port's `postMessage`, `addEventListener` and `start`, and `document.open/write/close` before any artifact code runs, so an artifact can neither reach the port nor stop the confirmation or the answer by replacing them.
- Once the child page has loaded, the shim posts it that message (`childDocumentMessage` in `src/bridge-protocol.ts`) with target origin `'*'`, since the child's origin is opaque, and transfers one port of a `MessageChannel` it opens for that render; it closes its own end when it removes the child. With `scriptsEnabled` the HTML is `injectFrameRuntime(html)`; without, `injectScriptlessCsp(html)`.
- `injectCsp` puts the artifact CSP meta tag first in the document's only `<head>`; `injectFrameRuntime` adds, right after it, the one script that runs before any artifact script: it takes the render's port, runs the containment prelude (`src/containment-prelude.ts`, below), and if the prelude throws, adds a `script-src 'none'` policy so that no artifact script runs and reports the render as `uncontained`; without a port it adds the same policy and stops. It takes the built-ins that policy needs before the prelude runs, so a prelude that fails after wrapping some of them cannot stop it; then it posts `ready`, `resize` (from a `ResizeObserver` on the root element) and uncaught `error` events on the render's port. The runtime starts a task after the written document's `load`, behind the loader's confirmation, and holds up to `SANDBOX_MESSAGE_RATE_PER_S` errors until then, in a list of object literals rather than an array, since an artifact that plants an index setter on `Array.prototype` before `load` could otherwise swap a held report for one of its own. `injectScriptlessCsp` puts a meta tag whose policy has `script-src 'none'` instead, and no runtime.
- The artifact policy blocks `fetch`, XHR, WebSocket, beacons and every external subresource. It cannot block WebRTC: it carries `webrtc 'block'`, but no engine recognises that directive yet. The prelude contains it in scripted renders, as a best-effort blocklist of the APIs named here, with no exact public precedent. It deletes `RTCPeerConnection`, `webkitRTCPeerConnection`, `RTCDataChannel`, `RTCSessionDescription`, `RTCIceCandidate`, `RTCRtpSender` and `RTCRtpReceiver` from the window, and since a nested frame would get a fresh realm with its own, it refuses frames from `createElement`, `createElementNS`, `DOMImplementation.createDocument` (an XHTML frame as root element), customized built-ins, `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `setHTMLUnsafe`, `setHTML` and `execCommand('insertHTML')` (checking markup first in an inert copy of its context, or in an inert XML document when the target lives in one, except for `setHTMLUnsafe` and `setHTML`, which parse HTML everywhere, where a `<noscript>` or a declarative shadow root also refuses, and walking templates and shadow roots with an explicit stack so that no depth overflows the check), strips them from what `DOMParser`, `createContextualFragment`, `parseHTMLUnsafe`, `parseHTML` and XSLT return, refuses `document.write` and `writeln`, and removes any frame that a `MutationObserver` on the document and on each root from `attachShadow` still sees, shadow roots included, handling every record of a batch and removing a node whose handling throws. It captures the built-ins it calls first, and since the artifact then owns every prototype and iterator in the realm, its wrappers never assign to an array or object and never iterate, spread or destructure once it is set up: they hand array literals, and dictionaries without a prototype, to the built-ins they captured, since WebIDL reads a dictionary's missing members through `Object.prototype`; `DOMTokenList.add` passes each token on by itself once it is checked. The canary probes each path in Chromium, Firefox and WebKit. The policy does not govern resource hints either, and WebKit connects to a hint link's host as soon as the link is connected: the loader strips hint links from the markup, and the prelude refuses any write that gives a `<link>` a hint `rel` (the `rel` and `relList` properties, `DOMTokenList` methods, the `setAttribute` family, `NamedNodeMap.setNamedItem` and attribute nodes) and treats hint links in markup and parser results as it treats frames. Scripts-off renders can do neither. What remains is open (ADR 0004).
- Scripts off is held twice. `scriptless.html` is served with a header CSP whose `script-src` allows only the loader, by its SHA-256 hash, so no artifact script, inline handler or `javascript:` URL can run under it; the injected `script-src 'none'` meta blocks them again. The child still needs `allow-scripts`, for the loader.
- The shim accepts a message as the artifact's only when it arrives on the current render's port, at most `SANDBOX_MESSAGE_RATE_PER_S` per rolling second, and only `ready`, `resize`, `error` or `uncontained` with the right field types, and only once the loader has confirmed the write on that port. It ignores what a child posts to its window. A port belongs to the document it was transferred to, so a document that replaced the written one in the same frame (a `javascript:`, `data:` or `blob:` navigation, which the shim's policy refuses today, or another navigation) cannot post on it. The loader's answer and its confirmation are checked first and never forwarded.
- Navigation guard: the child page's own `load` triggers the post. Any later `load` is either the write's, which engines that follow the spec fire on `document.close()` and which Chromium, with the child in a process of its own as Chrome runs it, can deliver before or after the loader's confirmation, or a document that replaced the written one; nothing orders a frame's `load` against a message on the port, so the shim does not judge a load by when it comes. It asks instead: on each such load it posts `{ type: 'knowtis-sandbox:probe' }` on the render's port, and only the written document, which holds that port, can answer. An answer within `SANDBOX_PROBE_TIMEOUT_MS` (2 s, in `@knowtis/shared-types`) keeps the child; without one the shim removes it and posts `navigated-away`. The port delivers in order, so each answer settles the oldest question, and an answer that no question asked counts for none. This holds whether or not an engine fires the write's load, and it also reports a navigation while the artifact is being written or after it stops its own document (`window.stop()`), which the guard used to take for the write's load. The deadline only runs after an extra load: a slow artifact is never torn down, only a child whose main thread stays blocked for 2 s right after such a load. In Chromium, Firefox and WebKit the shim's `frame-src 'self'` blocks a navigation that leaves the sandbox origin, and what the guard sees differs: Chromium puts an error document in the written one's place, so it is reported; WebKit fires the child's `load` but keeps the written document, which answers, and Firefox fires no `load`, so neither reports it, the artifact stays on screen, and nothing leaves. A navigation to a path on the sandbox origin replaces the document and is reported in all three. Scripts-off renders cannot navigate.
- With scripts off nothing reports a height, so the app keeps the frame at its own size.

## Configuration

`VITE_ARTIFACT_PARENT_ORIGINS` (build time, comma-separated) lists the exact app origins allowed to connect. In production it is `https://knowtis.app,capacitor://localhost`: the web app and the Capacitor iOS app. Unset means `http://localhost:4200`, the notes dev server, except in a Vercel build (`VERCEL=1`, which `vercel build` and Vercel's own builds set), where an unset variable fails the build. Anything other than an exact `http(s)` origin or the literal `capacitor://localhost` fails it everywhere (`src/parent-origins.ts`); that literal is compared as written, because a URL parser gives the `capacitor:` scheme an opaque origin (`"null"`). Every Capacitor app on any device has that origin, so any of them can frame the shim and connect; that is acceptable only because the sandbox holds no authority (ADR 0004). The Android app (`https://localhost`) is not listed. The variable names the apps, never the sandbox origin itself: the pages reach their own origin only through relative paths and `'self'`.

The sandbox origin is configuration on the app side: `VITE_ARTIFACT_SANDBOX_ORIGIN` in `apps/notes`, which `SandboxedHtmlFrame` (`apps/notes/src/components/artifacts/html/`) reads and refuses unless it is an exact `http(s)` origin on another site than the app's: not on the app's host, on any port or scheme, nor on a subdomain of it. Without the Public Suffix List the component cannot see that two sibling subdomains share a site, which matters only if the app moves off its apex domain. That component renders every artifact with scripts off under a run cover first and asks for a scripted render only once the user clicks it, again on each display: new HTML, the same HTML shown again, or scripts turned off and on again (G11 in ADR 0004). If the shim does not answer `ready` within 10 s of its frame's load, the component shows an error and reports it. In production it is `https://knowtis-usercontent.vercel.app`, the Vercel project `knowtis-usercontent` (team `startrupers`). `vercel.app` is on the [Public Suffix List](https://publicsuffix.org/list/), so that host is a site of its own, apart from `knowtis.app` and from every other `*.vercel.app` project. Moving to an own domain later changes that variable and the app's `frame-src`, nothing here.

`vercel.json` sends the headers, pinned by `src/security-headers.test.ts`. Every path except the two child pages gets the strict shim CSP (the exclusion matches only those exact paths, so one that merely starts with a child page's name gets it too), with `frame-src 'self'` so the shim may only frame its own origin. `child.html` gets the artifact policy (the same one `injectCsp` injects); `scriptless.html` gets the scriptless policy with `script-src 'sha256-…'` for the loader, and the test recomputes that hash from `public/v1/scriptless.html`, so editing the loader without updating `vercel.json` fails CI. The shim allows `frame-ancestors https://knowtis.app capacitor://localhost`, and both child pages `frame-ancestors 'self' https://knowtis.app capacitor://localhost`: browsers check every ancestor, WebKit in the iOS app included, so a child must allow both the shim (`'self'`, the sandbox origin, which the headers do not name so that the origin stays configuration) and the app above it. A change of app origin therefore means editing the three `frame-ancestors` values and `VITE_ARTIFACT_PARENT_ORIGINS`. Both child pages also send `X-DNS-Prefetch-Control: off`. All three pages are served `no-store`: Vercel answers a revalidation with a `304` that carries no headers, which would let a returning browser keep an outdated policy. `nx serve` and `nx preview` do not send these headers, so a test of the sandbox's isolation must serve the build with them: the shim's `frame-src` is what blocks a child's navigation to another origin. The canary in `apps/notes-e2e` (`src/sandbox-canary.spec.ts`) does that: `support/sandbox-server.ts` serves `dist/apps/artifact-sandbox` with the header rules read from this `vercel.json`, with `https://knowtis.app` in each `frame-ancestors` replaced by the e2e notes origin, on its own port; it refuses to start when a policy lacks `https://knowtis.app` or `capacitor://localhost`, and the spec drives the real frame component in Chromium, Firefox and WebKit.

## Local development

- `pnpm nx serve artifact-sandbox`: `http://localhost:4500/v1/frame.html`.
- `pnpm nx preview artifact-sandbox`: the production build on `http://localhost:4501/v1/frame.html`.
- `pnpm nx test artifact-sandbox`, `pnpm nx lint artifact-sandbox`, `pnpm nx build artifact-sandbox`.
- Pointing a local notes app at it needs a sandbox on another site, which `SandboxedHtmlFrame` checks: serve one on `localhost` and the other on `127.0.0.1`, as the canary does.

## Deploying

CI's `deploy-artifact-sandbox` job ships this app to the Vercel project `knowtis-usercontent` (team `startrupers`) on every push to `main` that affects it, through its own files or any dependency in the Nx graph such as `packages/shared/types/src/lib/artifact-sandbox.types.ts`, then checks that each page answers `200` with `no-store` and one policy whose `frame-ancestors` admits both production parents. That check runs after the deploy, so a failure leaves the build live until a rollback or a fix. The project has no Git connection, so CI is its only writer.

- A breaking protocol change ships as a new `/v2/` path beside `/v1/`, in the same change, and the app moves to it; `/v1/` never changes incompatibly, since an app build that is still live or cached keeps speaking it.

The steps below are the by-hand path, for a rollback or when CI is unavailable:

1. Set the production variable `VITE_ARTIFACT_PARENT_ORIGINS=https://knowtis.app,capacitor://localhost` on the project: the web app and the Capacitor iOS app. Keep its Root Directory at the repository root: `vercel.json` builds with `pnpm nx build artifact-sandbox` and serves `dist/apps/artifact-sandbox`. Leave Git unconnected; `vercel.json` also sets `git.deploymentEnabled: false`.
2. In a fresh clone (`vercel pull` writes `.vercel/` at the repository root, where the notes project is linked), set `VERCEL_ORG_ID` to the ID of the `startrupers` team (`team_…`) and `VERCEL_PROJECT_ID` to the ID of the `knowtis-usercontent` project (`prj_…`). These are IDs, not names: both appear in the project settings, and as `orgId` and `projectId` in `.vercel/project.json` after `vercel link` in that fresh clone. Then:

   These use the Vercel CLI version CI pins (`VERCEL_CLI_VERSION` in `.github/workflows/ci.yml`):

   ```bash
   VERCEL_CLI_VERSION=$(sed -n 's/^  VERCEL_CLI_VERSION: //p' .github/workflows/ci.yml)
   : "${VERCEL_CLI_VERSION:?not found in .github/workflows/ci.yml}"
   pnpm dlx "vercel@$VERCEL_CLI_VERSION" pull --yes --environment=production
   pnpm dlx "vercel@$VERCEL_CLI_VERSION" build --prod --local-config=apps/artifact-sandbox/vercel.json
   pnpm dlx "vercel@$VERCEL_CLI_VERSION" deploy --prebuilt --prod --local-config=apps/artifact-sandbox/vercel.json
   ```

3. Confirm the production URL the deploy reports; it is expected to be `https://knowtis-usercontent.vercel.app`. It must answer without Vercel's Deployment Protection, or no browser can load the frame.
4. Confirm the production build has the right `VITE_ARTIFACT_PARENT_ORIGINS`. `vercel build` fails without it, but a wrong origin still builds, and that shim would refuse the app. The shim's scripts carry the configured list as a quoted literal. This fetches every script `frame.html` loads, whatever the bundle is named, keeps the quoted lists of two or more origins (the shim's own code also holds `"capacitor://localhost"` alone, which a plain search would find in any build) and looks for each origin in them:

   ```bash
   SANDBOX=https://knowtis-usercontent.vercel.app
   LIST=$(for src in $(curl -s "$SANDBOX/v1/frame.html" | grep -o '<script[^>]* src="[^"]*"' | sed 's/.* src="//; s/"$//'); do
     curl -s "$SANDBOX$src"
   done | grep -oE '"( *[a-z]+://[^", ]+ *,)+ *[a-z]+://[^", ]+ *"' | tr -d '" ' | tr ',' '\n')
   grep -cxF https://knowtis.app <<<"$LIST"
   grep -cxF capacitor://localhost <<<"$LIST"
   ```

   Each line must print at least `1`: both origins must be in the list, in any order and with any spaces around the commas. Once the notes app embeds the sandbox, also check that an artifact renders on `https://knowtis.app` and in the iOS app: the shim answers `ready` only to a listed origin.

5. Check each page's headers: `curl -sI https://knowtis-usercontent.vercel.app/v1/frame.html`, `…/v1/child.html` and `…/v1/scriptless.html` must each return `200`, exactly one `Content-Security-Policy` (the shim policy, the artifact policy and the scriptless policy with the loader hash) and `Cache-Control: no-store`, and the two child pages `X-DNS-Prefetch-Control: off`.
6. Check the handshake from the app's origin: in a tab on `https://knowtis.app`, run this in the DevTools console. It frames the shim and connects as `SandboxedHtmlFrame` does, with `SANDBOX_CONNECT_MESSAGE_TYPE` and `SANDBOX_PROTOCOL_VERSION` from `artifact-sandbox.types.ts`, and prints `ready` only if the shim's `frame-ancestors` and `VITE_ARTIFACT_PARENT_ORIGINS` both allow the app and no Deployment Protection page stands in for the shim:

   ```js
   (() => {
     const SANDBOX = 'https://knowtis-usercontent.vercel.app';
     const frame = document.createElement('iframe');
     frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
     frame.src = `${SANDBOX}/v1/frame.html`;
     const unanswered = setTimeout(() => {
       console.error('The sandbox did not answer ready within 10 s');
       frame.remove();
     }, 10_000);
     frame.addEventListener(
       'load',
       () => {
         const { port1, port2 } = new MessageChannel();
         port1.onmessage = ({ data }) => {
           if (data?.type === 'ready') {
             clearTimeout(unanswered);
             console.log('ready');
             frame.remove();
           }
         };
         frame.contentWindow.postMessage(
           { type: 'knowtis-sandbox:connect', version: 1 },
           SANDBOX,
           [port2]
         );
       },
       { once: true }
     );
     document.body.append(frame);
   })();
   ```

   The same snippet, run in Safari's Web Inspector on a debug build of the iOS app, checks `capacitor://localhost`.

7. Point the notes app at it before a screen renders artifacts: set `VITE_ARTIFACT_SANDBOX_ORIGIN` to the confirmed URL on the notes Vercel project. The root `vercel.json` report-only `frame-src` already names `https://knowtis-usercontent.vercel.app`; if the confirmed URL differs, change it there and in `apps/notes/src/security-headers.test.ts` too.

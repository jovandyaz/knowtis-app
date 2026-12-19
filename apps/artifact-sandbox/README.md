# Artifact sandbox

A static page that renders untrusted, model-generated HTML artifacts away from the app. The notes app embeds `<sandbox origin>/v1/frame.html`; the shim in that page renders each artifact in a nested `sandbox` iframe whose origin is opaque, so the artifact reaches no cookie, storage, token, app DOM or API. The shim holds no secrets, makes no network request and uses no framework. Design and threat model: [ADR 0004](../../docs/adr/0004-render-model-html-on-a-separate-origin.md).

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

| Direction  | Message                                    | Meaning                                                                                     |
| ---------- | ------------------------------------------ | ------------------------------------------------------------------------------------------- |
| app → shim | `{ type: 'render', html, scriptsEnabled }` | Replace whatever is shown with this artifact. Send it again for each streamed update.       |
| app → shim | `{ type: 'stop' }`                         | Remove the artifact.                                                                        |
| shim → app | `{ type: 'ready' }`                        | Sent once per connection; `render` may follow. The artifact's own `ready` is not forwarded. |
| shim → app | `{ type: 'resize', height }`               | The artifact's document height in px, rounded up and clamped to `SANDBOX_MAX_HEIGHT_PX`.    |
| shim → app | `{ type: 'error', message }`               | An uncaught error in the artifact (at most 500 characters), or a message the shim refused.  |
| shim → app | `{ type: 'navigated-away' }`               | The artifact tried to leave its frame and was removed. The app shows the warning.           |

How the shim renders:

- Each `render` creates a fresh child iframe. With `scriptsEnabled` it carries `sandbox="allow-scripts"` and `srcdoc` is `injectFrameRuntime(html)`; without, `sandbox=""` and `injectCsp(html)`. No child is ever granted same-origin, forms, popups, modals, downloads, pointer lock or top navigation.
- `injectCsp` puts the frame CSP meta tag first in the document's only `<head>`; `injectFrameRuntime` adds, right after it, a script that posts `ready`, `resize` (from a `ResizeObserver` on the root element) and uncaught `error` events to the shim, before any artifact script runs.
- The shim accepts a message as the artifact's only when its source is the current child's window, at most `SANDBOX_MESSAGE_RATE_PER_S` per rolling second, and only `ready`, `resize` or `error` with the right field types.
- The srcdoc document loads once. Any later `load` of the child means it navigated: the shim removes it and posts `navigated-away`. A navigation that starts before that first load completes is not caught this way.
- With scripts off nothing reports a height, so the app keeps the frame at its own size.

## Configuration

`VITE_ARTIFACT_PARENT_ORIGINS` (build time, comma-separated) lists the exact app origins allowed to connect, for example `https://knowtis.app`. Unset means `http://localhost:4200`, the notes dev server. Anything that is not an exact `http(s)` origin fails the build (`src/parent-origins.ts`). It names the app, never the sandbox domain itself.

`vercel.json` sends the shim's CSP and its other headers, pinned by `src/security-headers.test.ts`. `frame-ancestors` names the app origin, so a change of app origin means editing both `frame-ancestors` and `VITE_ARTIFACT_PARENT_ORIGINS`. `frame.html` is served `no-store`: Vercel answers a revalidation with a `304` that carries no headers, which would let a returning browser keep an outdated policy. `nx serve` and `nx preview` do not send these headers.

## Local development

- `pnpm nx serve artifact-sandbox`: `http://localhost:4500/v1/frame.html`.
- `pnpm nx preview artifact-sandbox`: the production build on `http://localhost:4501/v1/frame.html`.
- `pnpm nx test artifact-sandbox`, `pnpm nx lint artifact-sandbox`, `pnpm nx build artifact-sandbox`.

## Deploying (owner)

CI builds and tests this app but never deploys it. Until the owner adds a deploy job, deploys are manual:

1. Buy a separate registrable domain for user content (placeholder `knowtis-usercontent.app`). It must not be a subdomain of `knowtis.app`: the refresh cookie is scoped to `.knowtis.app`, so any request to a sibling subdomain carries it.
2. Create a Vercel project for the sandbox in the same team as the notes and backoffice projects. `vercel.json` sets `git.deploymentEnabled: false`, so pushes never deploy it.
3. In that project, set the production variable `VITE_ARTIFACT_PARENT_ORIGINS=https://knowtis.app`.
4. In a fresh clone (`vercel pull` writes `.vercel/` at the repository root, where the notes project is linked), with `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID` set to the new project:

   ```bash
   pnpm dlx vercel pull --yes --environment=production
   pnpm dlx vercel build --prod --local-config=apps/artifact-sandbox/vercel.json
   pnpm dlx vercel deploy --prebuilt --prod --local-config=apps/artifact-sandbox/vercel.json
   ```

5. Attach the domain to the project and add its DNS records at the registrar. Check that `curl -sI https://<domain>/v1/frame.html` returns the `Content-Security-Policy` and `Cache-Control: no-store` headers.
6. Point the notes app at it once it renders artifacts: set `VITE_ARTIFACT_SANDBOX_ORIGIN=https://<domain>` on the notes Vercel project and replace the placeholder sandbox origin in the root `vercel.json` `frame-src`.

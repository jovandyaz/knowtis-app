# ADR 0004: Render model-written HTML on a separate origin

- **Status:** Accepted
- **Date:** 2026-12-19, amended 2026-12-19 to load the child frame from a static page on the sandbox origin instead of `srcdoc`, and to record what Chromium does with a child's navigation
- **Scope:** HTML artifacts written by the copilot: the sandbox shim and its child page in `apps/artifact-sandbox` (built, not deployed) and their hosting project (planned), the frame component in `apps/notes` (planned), the `draftHtmlArtifact` tool in `apps/api/src/modules/agent/infrastructure/tools/` (planned), and the artifact store in `apps/api/src/modules/artifacts/` (planned extension). Builds on [ADR 0003](./0003-keep-the-owned-agent-loop.md) and the containment invariants in [AI.md](../AI.md).

## Context

The copilot should be able to answer with a small interactive page: a chart, a calculator, a study aid. This ADR fixes how such pages are produced, stored and executed. It is written before the code: the sandbox host and the frame will ship first, behind no user-visible feature, and the data model, agent tool, UI, evals and MCP work will follow after 2027-01-21.

**What an artifact is.** A single self-contained HTML document (inline style and script, `data:` images, no external URLs) written by the copilot as the input of one tool call. It is tied to a source note the user can read, so it appears in the note's artifact list beside flashcards, quizzes, summaries and mind maps, and on a public share link. It is versioned: each save or regeneration is an immutable version and the artifact points to its current one. It has two states: a draft (the tool call inside a conversation) and a saved artifact (a row the user created by pressing Save). The model only drafts; the user saves through REST, which re-authorizes as that user, so G1 and G2 hold without a new proposal type. It never enters the editor schema, embeddings, retrieval or memory extraction.

**Why the HTML is untrusted.** The model reads shared notes and fetched web pages, so its output can be steered by an attacker (prompt injection). In order of likelihood the threats are: HTML that exfiltrates the user's note text; HTML that reaches the app (cookies, tokens, parent DOM, the API with ambient credentials); phishing, such as a fake Knowtis login inside an artifact on a public link; resource abuse (loops, huge DOM); one artifact attacking another.

**Why a subdomain of the app is not enough.** In production the refresh cookie is `Domain=.knowtis.app`, derived from the frontend URL by `deriveCookieDomain` (`apps/api/src/modules/auth/utils/cookie.utils.ts`), so any request to a `*.knowtis.app` host carries it, and same-site also weakens `SameSite=Lax`. The access token lives in memory and `localStorage` holds only the user profile, which a frame with an opaque origin cannot read; the cookie is the reason to leave the registrable domain.

## Decision

Generate the HTML with an agent tool (`draftHtmlArtifact`, planned) and run it on a separate registrable domain, inside a static shim that holds the artifact in a nested, sandboxed frame. No artifact byte is ever served by URL: both pages on the sandbox domain are static, and the HTML only travels by message.

1. **Separate registrable domain** for the sandbox host. The domain is not bought yet: the code reads the sandbox origin from configuration (`VITE_ARTIFACT_SANDBOX_ORIGIN` in `apps/notes`, the allowed parent origins in the shim's build config) and never hardcodes it. `knowtis-usercontent.app` is only a placeholder. The owner buys the domain and creates the hosting project; agents do neither. This is the pattern Google documents for user content ([web.dev](https://web.dev/articles/securely-hosting-user-data)) and that, according to third-party write-ups ([Willison, 2024](https://simonwillison.net/2024/Aug/28/how-anthropic-built-artifacts/)) and their own docs, Claude artifacts, ChatGPT apps and v0 use on their own domains.
2. **Shim plus nested sandboxed frame.** The app embeds a static page from the sandbox domain, the shim (`/v1/frame.html`), and sends it the HTML over a `MessageChannel`. For each render the shim creates a child `<iframe sandbox="allow-scripts" src="/v1/child.html">`, a second static page on the sandbox domain whose only script is a loader. Once that page has loaded, the shim posts it the HTML and the loader writes it over its own document with `document.open()`, `write()` and `close()`. Without `allow-same-origin` the child has an opaque origin: no cookies, no storage, no access to the shim or the app ([MDN](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox), [WHATWG](https://html.spec.whatwg.org/dev/iframe-embed-object.html)). This is the double-iframe shape of the [MCP Apps spec](https://modelcontextprotocol.io/seps/1865-mcp-apps-interactive-user-interfaces-for-mcp) and the [OpenAI Apps SDK](https://developers.openai.com/apps-sdk/guides/security-privacy). Not granted: same-origin, top navigation, popups, forms, modals, downloads, pointer lock.

   _Amended 2026-12-19._ The child was first a `srcdoc` frame. In Chromium a `srcdoc` child inherits the shim's header CSP and both policies apply, so the shim's `script-src 'self'` blocked every artifact script and inline style and its `default-src 'none'` every `data:` image (observed with the built shim). Widening the shim's policy would have cost the shim its own protection against inline script. A child loaded by URL gets only the policy its own response carries, so the shim's stays strict.

3. **CSP twice, and the meta tag always injected.** The shim is served with `default-src 'none'; script-src 'self'; style-src 'self'; frame-src 'self'; frame-ancestors` limited to the app origins. `child.html` is served with the artifact policy (inline script and style, `data:`/`blob:` media, `connect-src 'none'`, `form-action 'none'`, `base-uri 'none'`) plus `frame-ancestors 'self'` and the app origins: browsers check every ancestor, and `'self'`, the sandbox origin, is the only way a static header can name the shim while the domain is configuration. The shim also injects the artifact policy as a meta tag, first in the head of the document the loader writes, so it holds even where the header does not. A script in a sandboxed frame cannot weaken a meta CSP once parsed ([Willison, 2026](https://simonwillison.net/2026/Apr/3/test-csp-iframe-escape/)). A render with scripts off (a tainted draft before its click, a preview while streaming) still needs the loader, so the child keeps `allow-scripts` and the injected meta carries `script-src 'none'` instead; that meta is what keeps G11 in the frame. CSP behaviour around frames differs by browser ([Mozilla bug 1803475](https://bugzilla.mozilla.org/show_bug.cgi?id=1803475)), so a canary (planned) will check the policies in Chromium, Firefox and WebKit.
4. **A bridge that accepts almost nothing.** Child to shim: `ready`, `resize`, `error`, schema-validated, rate-limited, accepted only from the child's own window. Shim to app over the transferred port only. App to shim: `render`, sent to the exact origin. No message lets an artifact read data, call a tool or call the API.
5. **Self-navigation guard.** The child loads twice, `child.html` and then the written artifact, because `document.close()` fires the frame's `load` again. The shim tears the child down on a third load and tells the app. See residual risks.
6. **Taint gate.** A draft from a turn that read web content or someone else's note (the `memory-taint.ts` signal) is `tainted`, and so is every version saved from it. Tainted HTML renders behind a click-to-run cover with scripts off, on every surface including public links. Untainted HTML from the user's own notes runs on display.
7. **Server-side checks as lint, not a boundary.** Size at most 24 KiB; must parse as HTML; no external URLs in `src`, `href`, `action`, CSS `url()` or `@import`; no `<meta http-equiv="refresh">` or `<base>`. A rejected draft returns an `{ error }` tool result so the model can retry in the turn. The sandbox is what holds.
8. **Labelled frame.** The frame always sits inside Knowtis chrome labelled as AI-generated and isolated, with no full-bleed mode on public pages, and the shim offers Stop.

Two containment invariants join G1-G9 in [AI.md](../AI.md) when the code that enforces them lands:

- **G10** Artifact HTML executes only in an opaque-origin frame on the sandbox domain, never in the app origin.
- **G11** A draft from a tainted turn never runs scripts until the user clicks, on any surface.

Only the shim and its child page are built (`apps/artifact-sandbox`, not deployed); the rest of this decision describes what will be built. Owner decisions of 2026-12-19: separate usercontent domain; a static child page instead of a `srcdoc` child, keeping the shim's CSP strict; a `html_artifacts` kill switch in `feature_flags` (lands with the agent tool); generation by agent tool; tainted artifacts on public links only after click-to-run; MCP read-only in v1; size cap stays 24 KiB.

## Options considered

**Where the HTML is generated**

| Option                                          | Effort | Risk                                                | Assessment                                                                                                            |
| ----------------------------------------------- | ------ | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| **A. Agent tool (chosen)**                      | M      | Medium: touches stream forwarding, adds G10 and G11 | Conversational, iterative and streamed; reuses quota, failover, taint and transcript persistence from the owned loop. |
| B. Fifth type on the structured-output pipeline | S      | Low                                                 | A "generate interactive" button like flashcards, but no streaming preview and no iteration in chat.                   |
| C. Both, sharing validator and save service     | M+S    | Low once A exists                                   | Only if usage shows people want one-click generation; B stays available later.                                        |

**Where it runs**

| Option                                                    | Isolation                                                                                                                                         | Assessment                                                                         |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| R1. `sandbox="allow-scripts"` srcdoc inside `knowtis.app` | Opaque origin but same-site with the app and the refresh cookie; srcdoc CSP inheritance differs by browser; the notes CSP must loosen `frame-src` | Throwaway spike at most.                                                           |
| R2. Serve each artifact by URL from a usercontent domain  | Strong, with CSP and `sandbox` as HTTP headers; needs signed, expiring per-artifact tokens because the domain has no auth                         | More moving parts than R3 for the same isolation.                                  |
| **R3. Static shim on a usercontent domain (chosen)**      | Cross-site plus opaque origin plus two CSPs; HTML travels by `postMessage`, no artifact byte is ever on a URL                                     | Streams naturally: re-render on each update. Same pattern as MCP Apps and ChatGPT. |

## Consequences

- **Gained:** a compromised model or a hostile shared note can make the page it writes run only in a frame that has no credentials, no storage, no network and no way to read app data. Sharing falls out of the existing public artifact list.
- **Cost:** a second domain and a second static project to own, renew and monitor; a child page whose header policy must match the injected one (`apps/artifact-sandbox/src/security-headers.test.ts` pins both); a bridge to keep minimal; cross-browser canaries to keep green.
- **Prerequisite outside the code:** the owner buys the domain and creates the hosting project. Until then the frame has no origin to point at, and the data model, agent tool, UI, evals and MCP work will not start before 2027-01-21 regardless.
- **Notes CSP:** `frame-src` goes from `'none'` to exactly the sandbox origin, and `apps/notes/src/security-headers.test.ts` pins it.
- **Limits:** v1 artifacts are single documents, at most 24 KiB, with no network access and no data bridge, so they cannot fetch or save anything.

### Residual risks

- **Self-navigation.** A sandboxed frame can navigate itself, and no CSP directive of its own forbids it. In Chromium the shim's `frame-src 'self'` blocks the child's navigation to another origin before any request leaves (observed 2026-12-19 for a delayed `location` change, a `location` change while the artifact is being written, and a `<meta http-equiv="refresh">`). Firefox and WebKit will be checked by the canary (planned); where an engine does not apply the shim's `frame-src`, the first request leaves with whatever its URL carries. A navigation to another path on the sandbox origin is allowed and reaches only the sandbox host's logs. Teardown on the third load reports a navigation after the artifact has loaded, but not one that starts while it is being written: that one replaces the document before its own `load`. The taint gate mitigates what remains: the content most likely to be attacker-steered needs a click first. It is reduced, not solved.
- **Phishing on public links.** An artifact can draw a convincing fake login. The labelled chrome, the absence of a full-bleed mode, the disabled form submission and the click-to-run cover for tainted drafts reduce it; they do not remove it. A reader who types credentials into a rendered page can still be fooled.
- **The lint is not a boundary.** The URL scan catches honest mistakes and cheap injections; an obfuscated payload passes it and meets the sandbox.
- **Browser divergence.** How CSP reaches a sandboxed child, through `srcdoc` inheritance or the embedder's `frame-src`, has differed between engines; the canary will guard today's behaviour only.

## Revisit when

- Artifacts larger than 24 KiB are needed. Then revisit the cap together with the cost of streaming and storing them.
- Artifacts need to call tools or read data (MCP Apps `tools/call`). That adds a message channel with authority and needs its own threat model.
- Version volume passes about 10,000 rows. Then revisit storage and retention.
- A browser ships a way to block self-navigation of a sandboxed frame, or changes how an embedder's `frame-src` or a `srcdoc` parent's CSP applies to a sandboxed child. Then revisit residual risk and the canary.
- Usage shows one-click generation is wanted. Then add option B on the shared validator.

## Sources

Checked 2026-12-19.

- Google, [Securely hosting user data in modern web applications](https://web.dev/articles/securely-hosting-user-data).
- MDN, [CSP `sandbox`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox) and [`HTMLIFrameElement.sandbox`](https://developer.mozilla.org/en-US/docs/Web/API/HTMLIFrameElement/sandbox); WHATWG, [the iframe element](https://html.spec.whatwg.org/dev/iframe-embed-object.html).
- Simon Willison, [CSP meta tag cannot be escaped from a sandboxed iframe](https://simonwillison.net/2026/Apr/3/test-csp-iframe-escape/) and [How Anthropic built Artifacts](https://simonwillison.net/2024/Aug/28/how-anthropic-built-artifacts/).
- MCP, [SEP-1865 MCP Apps](https://modelcontextprotocol.io/seps/1865-mcp-apps-interactive-user-interfaces-for-mcp) and the [ext-apps repo](https://github.com/modelcontextprotocol/ext-apps).
- OpenAI, [Apps SDK security and privacy](https://developers.openai.com/apps-sdk/guides/security-privacy). No official source describes the ChatGPT canvas preview sandbox, so it is not relied on. Anthropic publishes no official description of the Claude artifact sandbox either.
- v0, [Sandbox docs](https://v0.app/docs/sandbox): previews run on `*.vusercontent.net`.
- Mozilla, [bug 1803475](https://bugzilla.mozilla.org/show_bug.cgi?id=1803475): srcdoc CSP inheritance in sandboxed frames.

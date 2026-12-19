import type {
  SandboxErrorMessage,
  SandboxReadyMessage,
  SandboxResizeMessage,
} from '@knowtis/shared-types';

const FRAME_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'";

const CSP_META = `<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">`;

const READY: SandboxReadyMessage = { type: 'ready' };
const RESIZE_TYPE: SandboxResizeMessage['type'] = 'resize';
const ERROR_TYPE: SandboxErrorMessage['type'] = 'error';

// The parent is always the shim, and a sandboxed child cannot navigate it, so
// the target origin needs no pinning. It is captured up front because an
// artifact's own top-level `let parent` would shadow the global for later calls.
const FRAME_RUNTIME_SCRIPT = `<script>(() => {
  const shim = window.parent;
  const root = document.documentElement;
  const post = (message) => shim.postMessage(message, '*');
  post(${JSON.stringify(READY)});
  new ResizeObserver(() => {
    post({ type: ${JSON.stringify(RESIZE_TYPE)}, height: Math.ceil(root.getBoundingClientRect().height) });
  }).observe(root);
  addEventListener('error', (event) => {
    post({ type: ${JSON.stringify(ERROR_TYPE)}, message: String(event.message) });
  });
})();</script>`;

/**
 * The artifact document with the frame CSP as the first element of its only `<head>`.
 *
 * The artifact's own `<!doctype>`, `<html>` and `<head>` tags then parse as stray tags: the parser
 * merges `<html>` attributes, drops the rest and files the head elements that follow (`meta`,
 * `style`, `script`, `title`) into this head, after the CSP. Searching the artifact for its `<head>`
 * instead could match one inside a comment or a script string.
 */
export function injectCsp(html: string): string {
  return `<!doctype html><html><head>${CSP_META}</head>${html}`;
}

/**
 * `injectCsp` plus, right after the CSP, the script that reports `ready`, the document height and
 * uncaught errors to the shim. It runs before any artifact script.
 */
export function injectFrameRuntime(html: string): string {
  return injectCsp(`${FRAME_RUNTIME_SCRIPT}${html}`);
}

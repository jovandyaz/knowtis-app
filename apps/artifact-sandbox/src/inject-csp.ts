import {
  SANDBOX_MESSAGE_RATE_PER_S,
  type SandboxErrorMessage,
  type SandboxReadyMessage,
  type SandboxResizeMessage,
  type SandboxUncontainedMessage,
} from '@knowtis/shared-types';

import { CONTAINMENT_PRELUDE } from './containment-prelude';

// No engine recognises webrtc 'block' yet, so it only takes effect once one ships it.
const FRAME_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; webrtc 'block'";
const SCRIPTLESS_FRAME_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; webrtc 'block'";

const CSP_META = `<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">`;
const SCRIPTLESS_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${SCRIPTLESS_FRAME_CSP}">`;

const READY: SandboxReadyMessage = { type: 'ready' };
const RESIZE_TYPE: SandboxResizeMessage['type'] = 'resize';
const ERROR_TYPE: SandboxErrorMessage['type'] = 'error';
const UNCONTAINED_TYPE: SandboxUncontainedMessage['type'] = 'uncontained';

/** The window property through which the loader hands the render's port to the frame runtime. */
export const RUNTIME_PORT_PROPERTY = 'knowtisSandboxPort';

const SCRIPTS_BLOCKED_CSP = "script-src 'none'";
const PRELUDE_FAILED_MESSAGE =
  'The sandbox could not contain this artifact, so its scripts are blocked:';

// The runtime is the written document's first script, so it takes what blocking scripts needs
// and the port before the prelude or any artifact script can change, fail or read them.
// Without a port, or with a prelude that fails, a stricter policy stops the artifact's scripts.
// The shim relays nothing before the loader's confirmation, which the loader's load listener
// queues first, so the runtime holds its reports until a task after load, by the prelude's rule:
// in a list of object literals, never in an array whose index setters the artifact can own.
const FRAME_RUNTIME_SCRIPT = `<script>(() => {
  const apply = Reflect.apply;
  const create = Document.prototype.createElement;
  const setAttribute = Element.prototype.setAttribute;
  const append = Element.prototype.append;
  const head = document.head;
  const blockScripts = () => {
    const policy = apply(create, document, ['meta']);
    apply(setAttribute, policy, ['http-equiv', 'Content-Security-Policy']);
    apply(setAttribute, policy, ['content', ${JSON.stringify(SCRIPTS_BLOCKED_CSP)}]);
    apply(append, head, [policy]);
  };
  let port;
  let send;
  try {
    port = window[${JSON.stringify(RUNTIME_PORT_PROPERTY)}];
    delete window[${JSON.stringify(RUNTIME_PORT_PROPERTY)}];
    send = port.postMessage;
  } catch {
    blockScripts();
    return;
  }
  const root = document.documentElement;
  const later = window.setTimeout.bind(window);
  let latestHeld = null;
  let heldCount = 0;
  let relaying = false;
  const post = (message) => apply(send, port, [message]);
  const report = (message) => {
    if (relaying) {
      post(message);
    } else if (heldCount < ${SANDBOX_MESSAGE_RATE_PER_S}) {
      latestHeld = { message, earlier: latestHeld };
      heldCount += 1;
    }
  };
  try {
    ${CONTAINMENT_PRELUDE}
  } catch (error) {
    blockScripts();
    report({ type: ${JSON.stringify(UNCONTAINED_TYPE)}, message: ${JSON.stringify(PRELUDE_FAILED_MESSAGE)} + ' ' + String(error) });
  }
  addEventListener('error', (event) => {
    report({ type: ${JSON.stringify(ERROR_TYPE)}, message: String(event.message) });
  });
  addEventListener('load', () => later(() => {
    relaying = true;
    post(${JSON.stringify(READY)});
    let oldestHeld = null;
    for (let entry = latestHeld; entry !== null; entry = entry.earlier) {
      oldestHeld = { message: entry.message, later: oldestHeld };
    }
    for (let entry = oldestHeld; entry !== null; entry = entry.later) {
      post(entry.message);
    }
    new ResizeObserver(() => {
      post({ type: ${JSON.stringify(RESIZE_TYPE)}, height: Math.ceil(root.getBoundingClientRect().height) });
    }).observe(root);
  }, 0), { capture: true, once: true });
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
  return withHeadMeta(CSP_META, html);
}

/**
 * `injectCsp` with a policy that also forbids every script, inline handler and `javascript:` URL.
 * The child frame keeps `allow-scripts` for its loader, so this policy is what keeps a scripts-off
 * render from running any artifact script.
 */
export function injectScriptlessCsp(html: string): string {
  return withHeadMeta(SCRIPTLESS_CSP_META, html);
}

function withHeadMeta(meta: string, html: string): string {
  return `<!doctype html><html><head>${meta}</head>${html}`;
}

/**
 * `injectCsp` plus, right after the CSP, the script that reports `ready`, the document height and
 * uncaught errors to the shim. It runs before any artifact script.
 */
export function injectFrameRuntime(html: string): string {
  return injectCsp(`${FRAME_RUNTIME_SCRIPT}${html}`);
}

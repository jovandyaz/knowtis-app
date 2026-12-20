import {
  SANDBOX_MESSAGE_RATE_PER_S,
  type SandboxFrameMessage,
  type SandboxRenderMessage,
} from '@knowtis/shared-types';

import {
  childDocumentMessage,
  createRateLimiter,
  isConnectMessage,
  isWrittenMessage,
  parseChildMessage,
  parseHostMessage,
} from './bridge-protocol';
import { injectFrameRuntime, injectScriptlessCsp } from './inject-csp';

const CHILD_FRAME_TITLE = 'Generated artifact';
const SCRIPTED_PAGE_PATH = '/v1/child.html';
const SCRIPTLESS_PAGE_PATH = '/v1/scriptless.html';
const CHILD_SANDBOX = 'allow-scripts';
const ANY_ORIGIN = '*';
const NONCE_BYTES = 16;
// The page's own load, then the one its document.close() fires in engines that follow the
// spec; the loader confirms only after both, so a load beyond them must be a navigation.
const MAX_LOADS_BEFORE_WRITTEN = 2;
const UNSUPPORTED_MESSAGE_ERROR = 'The sandbox does not support this message.';

export interface ShimOptions {
  /** The shim's own window, where the app's connect and the artifact's messages arrive. */
  window: Window;
  /** Exact app origins allowed to connect. */
  parentOrigins: readonly string[];
  /** Monotonic milliseconds, for the artifact's message rate limit. */
  now: () => number;
}

export interface Shim {
  dispose: () => void;
}

interface Child {
  frame: HTMLIFrameElement;
  nonce: string;
  loads: number;
  written: boolean;
  withinRate: () => boolean;
}

/**
 * Waits for one connect from an allowed parent, answers `ready` over the transferred port, then
 * renders each `render` in a fresh sandboxed child frame and relays what the child may say.
 */
export function startShim({ window, parentOrigins, now }: ShimOptions): Shim {
  const { document } = window;
  let port: MessagePort | null = null;
  let child: Child | null = null;

  function post(message: SandboxFrameMessage): void {
    port?.postMessage(message);
  }

  function removeChild(): void {
    child?.frame.remove();
    child = null;
  }

  function createNonce(): string {
    return Array.from(
      window.crypto.getRandomValues(new Uint8Array(NONCE_BYTES)),
      (byte) => byte.toString(16).padStart(2, '0')
    ).join('');
  }

  function render({ html, scriptsEnabled }: SandboxRenderMessage): void {
    removeChild();
    const frame = document.createElement('iframe');
    const rendered: Child = {
      frame,
      nonce: createNonce(),
      loads: 0,
      written: false,
      withinRate: createRateLimiter(SANDBOX_MESSAGE_RATE_PER_S, now),
    };
    const artifact = childDocumentMessage(
      scriptsEnabled ? injectFrameRuntime(html) : injectScriptlessCsp(html),
      rendered.nonce
    );
    frame.title = CHILD_FRAME_TITLE;
    frame.setAttribute('sandbox', CHILD_SANDBOX);
    frame.src = scriptsEnabled ? SCRIPTED_PAGE_PATH : SCRIPTLESS_PAGE_PATH;
    frame.addEventListener('load', () => {
      rendered.loads += 1;
      if (child !== rendered) {
        return;
      }
      if (rendered.loads === 1) {
        // The child's origin is opaque, so no target origin can name it.
        frame.contentWindow?.postMessage(artifact, ANY_ORIGIN);
      } else if (
        rendered.written ||
        rendered.loads > MAX_LOADS_BEFORE_WRITTEN
      ) {
        removeChild();
        post({ type: 'navigated-away' });
      }
    });
    child = rendered;
    document.body.append(frame);
  }

  function onHostMessage(event: MessageEvent): void {
    const message = parseHostMessage(event.data);
    if (message === null) {
      post({ type: 'error', message: UNSUPPORTED_MESSAGE_ERROR });
    } else if (message.type === 'render') {
      render(message);
    } else {
      removeChild();
    }
  }

  function onChildMessage(current: Child, data: unknown): void {
    if (isWrittenMessage(data, current.nonce)) {
      current.written = true;
      return;
    }
    if (!current.written || !current.withinRate()) {
      return;
    }
    const message = parseChildMessage(data);
    if (message === null || message.type === 'ready') {
      return;
    }
    if (message.type === 'resize') {
      current.frame.style.height = `${message.height}px`;
    }
    post(message);
  }

  function isConnect(event: MessageEvent): boolean {
    return (
      port === null &&
      event.ports.length === 1 &&
      event.source === window.parent &&
      parentOrigins.includes(event.origin) &&
      isConnectMessage(event.data)
    );
  }

  function onWindowMessage(event: MessageEvent): void {
    if (
      child !== null &&
      event.source !== null &&
      event.source === child.frame.contentWindow
    ) {
      onChildMessage(child, event.data);
    } else if (isConnect(event)) {
      const [transferred] = event.ports;
      port = transferred;
      port.onmessage = onHostMessage;
      post({ type: 'ready' });
    }
  }

  window.addEventListener('message', onWindowMessage);

  return {
    dispose: () => {
      window.removeEventListener('message', onWindowMessage);
      removeChild();
      port?.close();
      port = null;
    },
  };
}

import {
  SANDBOX_MESSAGE_RATE_PER_S,
  type SandboxFrameMessage,
  type SandboxRenderMessage,
} from '@knowtis/shared-types';

import {
  createRateLimiter,
  isConnectMessage,
  parseChildMessage,
  parseHostMessage,
} from './bridge-protocol';
import { injectCsp, injectFrameRuntime } from './inject-csp';

const CHILD_FRAME_TITLE = 'Generated artifact';
const SANDBOX_WITH_SCRIPTS = 'allow-scripts';
const SANDBOX_WITHOUT_SCRIPTS = '';
const SRCDOC_DOCUMENT_LOADS = 1;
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
  loads: number;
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

  function render({ html, scriptsEnabled }: SandboxRenderMessage): void {
    removeChild();
    const frame = document.createElement('iframe');
    const rendered: Child = {
      frame,
      loads: 0,
      withinRate: createRateLimiter(SANDBOX_MESSAGE_RATE_PER_S, now),
    };
    frame.title = CHILD_FRAME_TITLE;
    frame.setAttribute(
      'sandbox',
      scriptsEnabled ? SANDBOX_WITH_SCRIPTS : SANDBOX_WITHOUT_SCRIPTS
    );
    frame.srcdoc = scriptsEnabled ? injectFrameRuntime(html) : injectCsp(html);
    frame.addEventListener('load', () => {
      rendered.loads += 1;
      if (child === rendered && rendered.loads > SRCDOC_DOCUMENT_LOADS) {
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
    if (!current.withinRate()) {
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

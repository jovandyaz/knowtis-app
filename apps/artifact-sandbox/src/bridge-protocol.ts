import {
  SANDBOX_CONNECT_MESSAGE_TYPE,
  SANDBOX_MAX_HEIGHT_PX,
  SANDBOX_PROTOCOL_VERSION,
  type SandboxConnectMessage,
  type SandboxErrorMessage,
  type SandboxHostMessage,
  type SandboxReadyMessage,
  type SandboxResizeMessage,
  type SandboxUncontainedMessage,
} from '@knowtis/shared-types';

/** What an artifact may send the shim; `navigated-away` is the shim's own verdict. */
export type ChildFrameMessage =
  | SandboxReadyMessage
  | SandboxResizeMessage
  | SandboxErrorMessage
  | SandboxUncontainedMessage;

const CHILD_DOCUMENT_MESSAGE_TYPE = 'knowtis-sandbox:document';
const CHILD_DOCUMENT_VERSION = 1;
const WRITTEN_MESSAGE_TYPE = 'knowtis-sandbox:written';
const PROBE_MESSAGE_TYPE = 'knowtis-sandbox:probe';
const ALIVE_MESSAGE_TYPE = 'knowtis-sandbox:alive';

/**
 * What the shim posts to a child page, transferring with it the port of this render's channel;
 * the loader writes `html` over itself and leaves the port to the frame runtime alone.
 */
export interface ChildDocumentMessage {
  type: typeof CHILD_DOCUMENT_MESSAGE_TYPE;
  version: typeof CHILD_DOCUMENT_VERSION;
  html: string;
}

/** What the loader posts on the render's port once the document it wrote has loaded. */
export interface WrittenMessage {
  type: typeof WRITTEN_MESSAGE_TYPE;
}

/** What the shim posts on the render's port after each load of the child frame but its first. */
export interface ProbeMessage {
  type: typeof PROBE_MESSAGE_TYPE;
}

/**
 * What the loader answers on the render's port to every message the shim posts there. Only the
 * document the loader wrote can answer: one that replaced it has no port.
 */
export interface AliveMessage {
  type: typeof ALIVE_MESSAGE_TYPE;
}

const SANDBOX_ERROR_MESSAGE_MAX_CHARS = 500;
const ROLLING_WINDOW_MS = 1000;

export function childDocumentMessage(html: string): ChildDocumentMessage {
  return {
    type: CHILD_DOCUMENT_MESSAGE_TYPE,
    version: CHILD_DOCUMENT_VERSION,
    html,
  };
}

export function writtenMessage(): WrittenMessage {
  return { type: WRITTEN_MESSAGE_TYPE };
}

export function isWrittenMessage(data: unknown): boolean {
  return isRecord(data) && data['type'] === WRITTEN_MESSAGE_TYPE;
}

export function probeMessage(): ProbeMessage {
  return { type: PROBE_MESSAGE_TYPE };
}

export function aliveMessage(): AliveMessage {
  return { type: ALIVE_MESSAGE_TYPE };
}

export function isAliveMessage(data: unknown): boolean {
  return isRecord(data) && data['type'] === ALIVE_MESSAGE_TYPE;
}

function isRecord(data: unknown): data is Record<string, unknown> {
  return typeof data === 'object' && data !== null;
}

export function isConnectMessage(data: unknown): data is SandboxConnectMessage {
  return (
    isRecord(data) &&
    data['type'] === SANDBOX_CONNECT_MESSAGE_TYPE &&
    data['version'] === SANDBOX_PROTOCOL_VERSION
  );
}

/** The app's message with only its known fields, or null when it is not one. */
export function parseHostMessage(data: unknown): SandboxHostMessage | null {
  if (!isRecord(data)) {
    return null;
  }
  const { type, sequence, html, scriptsEnabled } = data;
  if (
    type === 'render' &&
    typeof sequence === 'number' &&
    Number.isSafeInteger(sequence) &&
    typeof html === 'string' &&
    typeof scriptsEnabled === 'boolean'
  ) {
    return { type, sequence, html, scriptsEnabled };
  }
  return type === 'stop' ? { type } : null;
}

/**
 * The artifact's message rebuilt from its known fields, with the height rounded up and clamped to
 * `SANDBOX_MAX_HEIGHT_PX` and the error text cut to `SANDBOX_ERROR_MESSAGE_MAX_CHARS`; null when
 * it is not one.
 */
export function parseChildMessage(data: unknown): ChildFrameMessage | null {
  if (!isRecord(data)) {
    return null;
  }
  const { type, height, message } = data;
  if (type === 'ready') {
    return { type };
  }
  if (
    type === 'resize' &&
    typeof height === 'number' &&
    Number.isFinite(height)
  ) {
    return {
      type,
      height: Math.min(Math.max(Math.ceil(height), 0), SANDBOX_MAX_HEIGHT_PX),
    };
  }
  if (
    (type === 'error' || type === 'uncontained') &&
    typeof message === 'string'
  ) {
    return { type, message: message.slice(0, SANDBOX_ERROR_MESSAGE_MAX_CHARS) };
  }
  return null;
}

/** Returns true for each call that fits `limit` calls in the last rolling second. */
export function createRateLimiter(
  limit: number,
  now: () => number
): () => boolean {
  const accepted: number[] = [];
  return () => {
    const time = now();
    while (accepted.length > 0 && time - accepted[0] >= ROLLING_WINDOW_MS) {
      accepted.shift();
    }
    if (accepted.length >= limit) {
      return false;
    }
    accepted.push(time);
    return true;
  };
}

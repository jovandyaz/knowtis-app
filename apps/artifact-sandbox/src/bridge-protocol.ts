import {
  SANDBOX_CONNECT_MESSAGE_TYPE,
  SANDBOX_MAX_HEIGHT_PX,
  SANDBOX_PROTOCOL_VERSION,
  type SandboxConnectMessage,
  type SandboxErrorMessage,
  type SandboxHostMessage,
  type SandboxReadyMessage,
  type SandboxResizeMessage,
} from '@knowtis/shared-types';

/** What an artifact may send the shim; `navigated-away` is the shim's own verdict. */
export type ChildFrameMessage =
  | SandboxReadyMessage
  | SandboxResizeMessage
  | SandboxErrorMessage;

const CHILD_DOCUMENT_MESSAGE_TYPE = 'knowtis-sandbox:document';
const CHILD_DOCUMENT_VERSION = 1;
const WRITTEN_MESSAGE_TYPE = 'knowtis-sandbox:written';

/**
 * What the shim posts to a child page, whose loader writes `html` over itself and keeps `nonce`
 * out of the written document.
 */
export interface ChildDocumentMessage {
  type: typeof CHILD_DOCUMENT_MESSAGE_TYPE;
  version: typeof CHILD_DOCUMENT_VERSION;
  html: string;
  nonce: string;
}

/** What the loader posts back once the document it wrote has loaded. */
export interface WrittenMessage {
  type: typeof WRITTEN_MESSAGE_TYPE;
  nonce: string;
}

const SANDBOX_ERROR_MESSAGE_MAX_CHARS = 500;
const ROLLING_WINDOW_MS = 1000;

export function childDocumentMessage(
  html: string,
  nonce: string
): ChildDocumentMessage {
  return {
    type: CHILD_DOCUMENT_MESSAGE_TYPE,
    version: CHILD_DOCUMENT_VERSION,
    html,
    nonce,
  };
}

export function writtenMessage(nonce: string): WrittenMessage {
  return { type: WRITTEN_MESSAGE_TYPE, nonce };
}

export function isWrittenMessage(data: unknown, nonce: string): boolean {
  return (
    isRecord(data) &&
    data['type'] === WRITTEN_MESSAGE_TYPE &&
    data['nonce'] === nonce
  );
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
  const { type, html, scriptsEnabled } = data;
  if (
    type === 'render' &&
    typeof html === 'string' &&
    typeof scriptsEnabled === 'boolean'
  ) {
    return { type, html, scriptsEnabled };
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
  if (type === 'error' && typeof message === 'string') {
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

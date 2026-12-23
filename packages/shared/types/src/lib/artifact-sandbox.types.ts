/** The shim refuses a connect message that carries any other version. */
export const SANDBOX_PROTOCOL_VERSION = 1;

/** The tallest `resize` the shim forwards; an artifact asking for more gets this. */
export const SANDBOX_MAX_HEIGHT_PX = 4000;

/** Messages per rolling second the shim accepts from one artifact; the rest are dropped. */
export const SANDBOX_MESSAGE_RATE_PER_S = 20;

/**
 * How long the shim waits, after any load of a render's frame but its first, for the written
 * document to answer that it is still there; without an answer it reports `navigated-away`.
 */
export const SANDBOX_PROBE_TIMEOUT_MS = 2000;

export const SANDBOX_CONNECT_MESSAGE_TYPE = 'knowtis-sandbox:connect';

/**
 * Sent once by the app with `window.postMessage(message, sandboxOrigin, [port])`; every later
 * message in either direction travels over that transferred port.
 */
export interface SandboxConnectMessage {
  type: typeof SANDBOX_CONNECT_MESSAGE_TYPE;
  version: typeof SANDBOX_PROTOCOL_VERSION;
}

export interface SandboxRenderMessage {
  type: 'render';
  /** Numbers the app's renders; what the shim reports about this one carries it back. */
  sequence: number;
  html: string;
  scriptsEnabled: boolean;
}

export interface SandboxStopMessage {
  type: 'stop';
}

/** App to shim, over the port. Each `render` replaces the previous artifact. */
export type SandboxHostMessage = SandboxRenderMessage | SandboxStopMessage;

export interface SandboxReadyMessage {
  type: 'ready';
}

export interface SandboxResizeMessage {
  type: 'resize';
  height: number;
}

export interface SandboxErrorMessage {
  type: 'error';
  message: string;
}

/** The render a shim report is about, by the `sequence` of its `render` message. */
export interface SandboxRenderReport {
  sequence: number;
}

export interface SandboxNavigatedAwayMessage extends SandboxRenderReport {
  type: 'navigated-away';
}

/** The sandbox could not contain the artifact, so it blocked the artifact's scripts; `message` says why. */
export interface SandboxUncontainedMessage {
  type: 'uncontained';
  message: string;
}

/**
 * Shim to app, over the port. `ready` arrives once per connection, after which the app may send
 * `render`; `navigated-away` means the artifact tried to leave its frame and was removed. What the
 * shim relays from an artifact carries the `sequence` of its render; an `error` without one is the
 * shim's own, about a message it could not read.
 */
export type SandboxFrameMessage =
  | SandboxReadyMessage
  | SandboxErrorMessage
  | ((SandboxResizeMessage | SandboxErrorMessage | SandboxUncontainedMessage) &
      SandboxRenderReport)
  | SandboxNavigatedAwayMessage;

/** The link types that name a resource hint, which no artifact may use: the sandbox strips them and the API refuses to store them. */
export const RESOURCE_HINT_RELS: readonly string[] = [
  'dns-prefetch',
  'preconnect',
  'prefetch',
  'prerender',
  'preload',
  'modulepreload',
];

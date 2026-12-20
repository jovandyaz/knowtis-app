/** The shim refuses a connect message that carries any other version. */
export const SANDBOX_PROTOCOL_VERSION = 1;

/** The tallest `resize` the shim forwards; an artifact asking for more gets this. */
export const SANDBOX_MAX_HEIGHT_PX = 4000;

/** Messages per rolling second the shim accepts from one artifact; the rest are dropped. */
export const SANDBOX_MESSAGE_RATE_PER_S = 20;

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

export interface SandboxNavigatedAwayMessage {
  type: 'navigated-away';
}

/**
 * Shim to app, over the port. `ready` arrives once per connection, after which the app may send
 * `render`; `navigated-away` means the artifact tried to leave its frame and was removed.
 */
export type SandboxFrameMessage =
  | SandboxReadyMessage
  | SandboxResizeMessage
  | SandboxErrorMessage
  | SandboxNavigatedAwayMessage;

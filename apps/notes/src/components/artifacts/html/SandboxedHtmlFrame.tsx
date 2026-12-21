import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type SyntheticEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import { Play } from 'lucide-react';

import { EmptyState, ErrorState } from '@knowtis/design-system';
import {
  SANDBOX_CONNECT_MESSAGE_TYPE,
  SANDBOX_MAX_HEIGHT_PX,
  SANDBOX_PROTOCOL_VERSION,
  type SandboxConnectMessage,
  type SandboxFrameMessage,
  type SandboxRenderMessage,
} from '@knowtis/shared-types';

export interface SandboxedHtmlFrameProps {
  html: string;
  /** Whether the artifact may run its scripts; each display still waits for the user's click. */
  scriptsEnabled: boolean;
  /** The frame's accessible name. */
  title: string;
  onError?: (message: string) => void;
}

const SHIM_PATH = '/v1/frame.html';
const SHIM_SANDBOX = 'allow-scripts allow-same-origin';
const WEB_PROTOCOLS: readonly string[] = ['http:', 'https:'];
/** The frame's height until the artifact reports its own, and for a scripts-off render. */
export const DEFAULT_FRAME_HEIGHT_PX = 320;
/** How long after the shim's frame loads the shim has to answer `ready` before the frame gives up. */
export const SHIM_READY_TIMEOUT_MS = 10_000;
const SHIM_UNANSWERED_ERROR =
  'The artifact sandbox did not answer, so the artifact cannot be shown.';
const FRAME_FAILURE_TEXT = {
  navigatedAway: {
    title: 'ai.artifacts.html.navigatedAway.title',
    message: 'ai.artifacts.html.navigatedAway.message',
  },
  unanswered: {
    title: 'ai.artifacts.html.unavailable.title',
    message: 'ai.artifacts.html.unavailable.message',
  },
  uncontained: {
    title: 'ai.artifacts.html.uncontained.title',
    message: 'ai.artifacts.html.uncontained.message',
  },
} as const;
type FrameFailure = keyof typeof FRAME_FAILURE_TEXT;

interface SandboxBridgeOptions {
  /** The exact origin the shim is served from; the connect message goes nowhere else. */
  sandboxOrigin: string;
  html: string;
  scriptsEnabled: boolean;
  onError?: ((message: string) => void) | undefined;
}

interface SandboxBridge {
  /** Connects to the shim; call it on every `load` of the shim's frame. */
  onFrameLoad: (event: SyntheticEvent<HTMLIFrameElement>) => void;
  /** The height the shim reports for the render it was last sent, or null until that render reports one. */
  height: number | null;
  /** Why nothing more of the render it shows is rendered, or null; any change starts over. */
  failure: FrameFailure | null;
}

const CONNECT: SandboxConnectMessage = {
  type: SANDBOX_CONNECT_MESSAGE_TYPE,
  version: SANDBOX_PROTOCOL_VERSION,
};

function isRecord(data: unknown): data is Record<string, unknown> {
  return typeof data === 'object' && data !== null;
}

function isSequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function parseFrameMessage(data: unknown): SandboxFrameMessage | null {
  if (!isRecord(data)) {
    return null;
  }
  const { type, height, message, sequence } = data;
  if (type === 'ready') {
    return { type };
  }
  if (type === 'navigated-away') {
    return isSequence(sequence) ? { type, sequence } : null;
  }
  if (
    type === 'resize' &&
    typeof height === 'number' &&
    Number.isFinite(height) &&
    isSequence(sequence)
  ) {
    return {
      type,
      sequence,
      height: Math.min(Math.max(Math.ceil(height), 0), SANDBOX_MAX_HEIGHT_PX),
    };
  }
  if (type === 'error' && typeof message === 'string') {
    return isSequence(sequence)
      ? { type, message, sequence }
      : { type, message };
  }
  if (
    type === 'uncontained' &&
    typeof message === 'string' &&
    isSequence(sequence)
  ) {
    return { type, message, sequence };
  }
  return null;
}

interface RenderState {
  sequence: number;
  html: string;
  scriptsEnabled: boolean;
}

interface ReportedHeight {
  sequence: number;
  height: number;
}

interface FailedRender {
  sequence: number;
  failure: FrameFailure;
}

/**
 * Speaks the sandbox protocol for one shim frame: on each load it transfers a fresh port to the
 * exact sandbox origin, then sends `render` over that port once the shim answers `ready` and
 * whenever the artifact changes. Messages posted to the window are never read. It stays private
 * to this file, so no other surface can post a scripted render without the run cover's click.
 */
function useSandboxBridge({
  sandboxOrigin,
  html,
  scriptsEnabled,
  onError,
}: SandboxBridgeOptions): SandboxBridge {
  const [current, setCurrent] = useState<RenderState>({
    sequence: 0,
    html,
    scriptsEnabled,
  });
  if (current.html !== html || current.scriptsEnabled !== scriptsEnabled) {
    setCurrent({ sequence: current.sequence + 1, html, scriptsEnabled });
  }
  const [reported, setReported] = useState<ReportedHeight | null>(null);
  const [failed, setFailed] = useState<FailedRender | null>(null);
  const port = useRef<MessagePort | null>(null);
  const ready = useRef(false);
  const readyTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestRender = useRef<SandboxRenderMessage>({
    type: 'render',
    ...current,
  });
  const latestOnError = useRef(onError);

  useEffect(() => {
    latestOnError.current = onError;
  }, [onError]);

  // A port message can land between a commit and its passive effects, and must not see the
  // display the commit replaced.
  useLayoutEffect(() => {
    latestRender.current = { type: 'render', ...current };
    if (ready.current) {
      port.current?.postMessage(latestRender.current);
    }
  }, [current]);

  const stopWaitingForReady = useCallback(() => {
    if (readyTimeout.current !== null) {
      clearTimeout(readyTimeout.current);
      readyTimeout.current = null;
    }
  }, []);

  const disconnect = useCallback(() => {
    stopWaitingForReady();
    port.current?.close();
    port.current = null;
    ready.current = false;
  }, [stopWaitingForReady]);

  useEffect(() => disconnect, [disconnect]);

  const onFrameLoad = useCallback(
    (event: SyntheticEvent<HTMLIFrameElement>) => {
      disconnect();
      const channel = new MessageChannel();
      port.current = channel.port1;
      channel.port1.onmessage = ({ data }: MessageEvent) => {
        const message = parseFrameMessage(data);
        // A report about a render the app has since replaced belongs to an artifact it no longer shows.
        if (
          message === null ||
          ('sequence' in message &&
            message.sequence !== latestRender.current.sequence)
        ) {
          return;
        }
        switch (message.type) {
          case 'ready':
            stopWaitingForReady();
            ready.current = true;
            setReported(null);
            channel.port1.postMessage(latestRender.current);
            return;
          case 'resize':
            setReported({ sequence: message.sequence, height: message.height });
            return;
          case 'error':
            latestOnError.current?.(message.message);
            return;
          case 'uncontained':
            disconnect();
            setFailed({ sequence: message.sequence, failure: 'uncontained' });
            latestOnError.current?.(message.message);
            return;
          case 'navigated-away':
            disconnect();
            setFailed({ sequence: message.sequence, failure: 'navigatedAway' });
            return;
        }
      };
      event.currentTarget.contentWindow?.postMessage(CONNECT, sandboxOrigin, [
        channel.port2,
      ]);
      // A shim that CSP, frame-ancestors or its parent origins refuse still loads but never answers.
      readyTimeout.current = setTimeout(() => {
        disconnect();
        setFailed({
          sequence: latestRender.current.sequence,
          failure: 'unanswered',
        });
        latestOnError.current?.(SHIM_UNANSWERED_ERROR);
      }, SHIM_READY_TIMEOUT_MS);
    },
    [disconnect, sandboxOrigin, stopWaitingForReady]
  );

  return {
    onFrameLoad,
    height: reported?.sequence === current.sequence ? reported.height : null,
    failure: failed?.sequence === current.sequence ? failed.failure : null,
  };
}

/** What the frame shows; a click runs scripts for this display only, and any change ends it. */
interface Display {
  html: string;
  scriptsEnabled: boolean;
  clicked: boolean;
}

function sandboxOrigin(): string {
  const configured = import.meta.env.VITE_ARTIFACT_SANDBOX_ORIGIN as
    | string
    | undefined;
  const url =
    configured && URL.canParse(configured) ? new URL(configured) : null;
  if (
    url === null ||
    url.origin !== configured ||
    !WEB_PROTOCOLS.includes(url.protocol)
  ) {
    throw new Error(
      `VITE_ARTIFACT_SANDBOX_ORIGIN must be the exact http(s) origin of the artifact sandbox; got "${configured ?? ''}"`
    );
  }
  if (isOnHostOrSubdomain(url.hostname, window.location.hostname)) {
    throw new Error(
      `VITE_ARTIFACT_SANDBOX_ORIGIN must be on another site than the app's, not on its host or a subdomain of it, or artifacts would run on the app's site; got "${configured}"`
    );
  }
  return url.origin;
}

function isOnHostOrSubdomain(hostname: string, host: string): boolean {
  return hostname === host || hostname.endsWith(`.${host}`);
}

/**
 * Renders model-written HTML through the sandbox shim on its own origin, never in the app's.
 * With scripts enabled, each display of the HTML first renders scripts-off under a cover and runs
 * only once the user clicks it; new HTML or scripts turned off and on again need a new click.
 * The frame takes the height the artifact reports, and is replaced by a warning if the artifact
 * tries to leave it, or by an error if the sandbox cannot contain it or the shim does not answer
 * within `SHIM_READY_TIMEOUT_MS`.
 */
export function SandboxedHtmlFrame({
  html,
  scriptsEnabled,
  title,
  onError,
}: SandboxedHtmlFrameProps) {
  const { t } = useTranslation('notes');
  const origin = sandboxOrigin();
  const [display, setDisplay] = useState<Display>({
    html,
    scriptsEnabled,
    clicked: false,
  });
  const shown =
    display.html === html && display.scriptsEnabled === scriptsEnabled;
  if (!shown) {
    setDisplay({ html, scriptsEnabled, clicked: false });
  }
  const running = scriptsEnabled && shown && display.clicked;
  const covered = scriptsEnabled && !running;
  const { onFrameLoad, height, failure } = useSandboxBridge({
    sandboxOrigin: origin,
    html,
    scriptsEnabled: running,
    onError,
  });

  if (failure !== null) {
    const text = FRAME_FAILURE_TEXT[failure];
    return (
      <ErrorState
        role="alert"
        fullHeight={false}
        title={t(text.title)}
        message={t(text.message)}
      />
    );
  }

  return (
    <div className="relative">
      <iframe
        src={`${origin}${SHIM_PATH}`}
        title={title}
        sandbox={SHIM_SANDBOX}
        allow=""
        referrerPolicy="no-referrer"
        loading="lazy"
        onLoad={onFrameLoad}
        inert={covered}
        className="block w-full border-0"
        style={{ height: height ?? DEFAULT_FRAME_HEIGHT_PX }}
      />
      {covered && (
        <EmptyState
          fullHeight={false}
          icon={<Play aria-hidden className="h-6 w-6 text-(--foreground)" />}
          title={t('ai.artifacts.html.runCover.title')}
          description={t('ai.artifacts.html.runCover.message')}
          action={{
            label: t('ai.artifacts.html.runCover.run'),
            onClick: () => setDisplay({ html, scriptsEnabled, clicked: true }),
          }}
          className="absolute inset-0 overflow-auto bg-(--background)/90 py-4"
        />
      )}
    </div>
  );
}

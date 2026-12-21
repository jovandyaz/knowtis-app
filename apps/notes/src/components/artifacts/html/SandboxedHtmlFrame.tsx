import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Play } from 'lucide-react';

import { EmptyState, ErrorState } from '@knowtis/design-system';

import { useSandboxBridge } from './use-sandbox-bridge';

export interface SandboxedHtmlFrameProps {
  html: string;
  /** Whether the artifact may run its scripts; it still waits for the user's click on this HTML. */
  scriptsEnabled: boolean;
  /** The frame's accessible name. */
  title: string;
  onError?: (message: string) => void;
}

const SHIM_PATH = '/v1/frame.html';
const SHIM_SANDBOX = 'allow-scripts allow-same-origin';
const WEB_PROTOCOLS: readonly string[] = ['http:', 'https:'];
const DEFAULT_FRAME_HEIGHT_PX = 320;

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
  return url.origin;
}

/**
 * Renders model-written HTML through the sandbox shim on its own origin, never in the app's.
 * With scripts enabled, each new HTML first renders scripts-off under a cover and runs only once
 * the user clicks it. The frame takes the height the artifact reports and is replaced by a
 * warning if the artifact tries to leave it.
 */
export function SandboxedHtmlFrame({
  html,
  scriptsEnabled,
  title,
  onError,
}: SandboxedHtmlFrameProps) {
  const { t } = useTranslation('notes');
  const origin = sandboxOrigin();
  const [runHtml, setRunHtml] = useState<string | null>(null);
  const running = scriptsEnabled && runHtml === html;
  const covered = scriptsEnabled && !running;
  const { onFrameLoad, height, navigatedAway } = useSandboxBridge({
    sandboxOrigin: origin,
    html,
    scriptsEnabled: running,
    onError,
  });

  if (navigatedAway) {
    return (
      <ErrorState
        role="alert"
        fullHeight={false}
        title={t('ai.artifacts.html.navigatedAway.title')}
        message={t('ai.artifacts.html.navigatedAway.message')}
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
            onClick: () => setRunHtml(html),
          }}
          className="absolute inset-0 overflow-auto bg-(--background)/90 py-4"
        />
      )}
    </div>
  );
}

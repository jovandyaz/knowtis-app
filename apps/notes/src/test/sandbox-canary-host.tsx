import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

import '../lib/i18n';

import { SandboxedHtmlFrame } from '../components/artifacts/html/SandboxedHtmlFrame';

interface CanaryArtifact {
  html: string;
  scriptsEnabled: boolean;
}

declare global {
  interface Window {
    /** Set by this host page; the sandbox canary in notes-e2e calls it. */
    renderSandboxCanary?: (html: string, scriptsEnabled: boolean) => void;
    /** Every error the frame relayed to this host page, in order. */
    sandboxCanaryErrors?: string[];
  }
}

const CANARY_FRAME_TITLE = 'Sandbox canary artifact';

/** The page the sandbox canary in notes-e2e drives through `window.renderSandboxCanary`. */
export function SandboxCanaryHost() {
  const [artifact, setArtifact] = useState<CanaryArtifact | null>(null);

  useEffect(() => {
    window.sandboxCanaryErrors = [];
    window.renderSandboxCanary = (html, scriptsEnabled) =>
      setArtifact({ html, scriptsEnabled });
    return () => {
      delete window.renderSandboxCanary;
      delete window.sandboxCanaryErrors;
    };
  }, []);

  return (
    <main>
      {artifact && (
        <SandboxedHtmlFrame
          html={artifact.html}
          scriptsEnabled={artifact.scriptsEnabled}
          title={CANARY_FRAME_TITLE}
          onError={(message) => window.sandboxCanaryErrors?.push(message)}
        />
      )}
    </main>
  );
}

const root = document.getElementById('root');
if (root === null) {
  throw new Error('The sandbox canary host has no #root element');
}

createRoot(root).render(
  <StrictMode>
    <SandboxCanaryHost />
  </StrictMode>
);

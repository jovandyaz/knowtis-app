import { useSyncExternalStore } from 'react';

const UNZOOMED_SCALE = 1;

function subscribe(onChange: () => void): () => void {
  const viewport = window.visualViewport;
  if (!viewport) {
    return () => {};
  }
  viewport.addEventListener('resize', onChange);
  viewport.addEventListener('scroll', onChange);
  return () => {
    viewport.removeEventListener('resize', onChange);
    viewport.removeEventListener('scroll', onChange);
  };
}

function getSnapshot(): number {
  const viewport = window.visualViewport;
  if (!viewport || viewport.scale > UNZOOMED_SCALE) {
    return 0;
  }
  // WebKit shrinks `innerHeight` along with the visual viewport; the root's
  // `clientHeight` is what still measures the layout viewport.
  const layoutHeight = document.documentElement.clientHeight;
  return Math.max(
    0,
    Math.floor(layoutHeight - viewport.height - viewport.offsetTop)
  );
}

function getServerSnapshot(): number {
  return 0;
}

/**
 * Pixels between the bottom of the layout viewport and the bottom of the
 * visual viewport: the height an on-screen keyboard covers, or 0 without one.
 */
export function useVisualViewportInset(): number {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

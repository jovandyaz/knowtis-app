import { parseParentOrigins } from './parent-origins';
import { startShim } from './shim';

startShim({
  window,
  parentOrigins: parseParentOrigins(
    import.meta.env.VITE_ARTIFACT_PARENT_ORIGINS
  ),
  now: () => performance.now(),
  setTimer: (callback, delayMs) => window.setTimeout(callback, delayMs),
  clearTimer: (timer) => window.clearTimeout(timer),
});

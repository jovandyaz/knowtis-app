import { App } from '@capacitor/app';
import { parseTokenExpiry } from '@jovandyaz/auth-react';

import { isNativeApp } from './platform';

const SESSION_REFRESH_MARGIN_MS = 60_000;

/** Native only: on the web `useSessionManager` already handles a tab becoming visible, so this stays silent there. */
export function onAppResume(listener: () => void): () => void {
  if (!isNativeApp()) {
    return () => {};
  }
  const handle = App.addListener('resume', listener);
  return () => {
    void handle.then((registered) => registered.remove());
  };
}

export function needsRefreshOnResume(token: string | null): boolean {
  const expiresAt = token ? parseTokenExpiry(token) : null;
  return (
    expiresAt !== null && expiresAt - Date.now() < SESSION_REFRESH_MARGIN_MS
  );
}

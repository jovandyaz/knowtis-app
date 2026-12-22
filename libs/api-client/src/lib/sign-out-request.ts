import { safeLocalStorage } from '@knowtis/shared-util';

const SIGN_OUT_STORAGE_KEY = 'knowtis-signed-out';

/** Remembers that the user asked to sign out. A logout waits for its turn and
 *  for the server, and the app can die or the page reload meanwhile. This is
 *  stored at once and survives both, so no refresh opens the session again. */
export function requestSignOut(): void {
  safeLocalStorage.setItem(SIGN_OUT_STORAGE_KEY, '1');
}

export function isSignOutRequested(): boolean {
  return safeLocalStorage.getItem(SIGN_OUT_STORAGE_KEY) !== null;
}

/** Call it under the session lock once this device cannot use the session the
 *  user left: its token is deleted or can no longer be read, or its cookie is
 *  cleared. `replaceSession` does it for a new session. */
export function settleSignOut(): void {
  safeLocalStorage.removeItem(SIGN_OUT_STORAGE_KEY);
}

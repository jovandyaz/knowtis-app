import type { AuthApiAdapter, AuthStoreInstance } from '@jovandyaz/auth-react';

import { isSignOutRequested } from '@knowtis/api-client';

interface PerformSessionLogoutDeps {
  /** `null` when another tab already logged out: the refresh cookie it shares
   *  with this one may belong to a newer login by now. */
  authApi: Pick<AuthApiAdapter, 'logout'> | null;
  authStore: AuthStoreInstance;
  redirect?: (() => void) | undefined;
}

let inflightLogout: Promise<void> | null = null;

/** Signs the user out at once, and redirects only when the session of this
 *  device is over, because a page that unloads drops the logout it waits for. It
 *  waits for one asked for elsewhere too, as from the menu. Requests that fail
 *  together share one logout. A guest stays put and keeps the session: this also
 *  runs after a refresh that worked, and a guest has no other credential. */
export function performSessionLogout(
  deps: PerformSessionLogoutDeps
): Promise<void> {
  inflightLogout ??= signOut(deps).finally(() => {
    inflightLogout = null;
  });
  return inflightLogout;
}

async function signOut({
  authApi,
  authStore,
  redirect,
}: PerformSessionLogoutDeps): Promise<void> {
  const { user } = authStore.getState();
  if (user) {
    authStore.getState().logout();
  }
  if (user?.isAnonymous) {
    return;
  }
  if (user || isSignOutRequested()) {
    await authApi?.logout();
  }
  redirect?.();
}

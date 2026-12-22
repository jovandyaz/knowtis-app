import type {
  AuthApiAdapter,
  AuthStoreInstance,
  TokenStorage,
} from '@jovandyaz/auth-react';

interface PerformSessionLogoutDeps {
  /** `null` when another tab already logged out: the refresh cookie it shares
   *  with this one may belong to a newer login by now. */
  authApi: Pick<AuthApiAdapter, 'logout'> | null;
  authStore: AuthStoreInstance;
  tokenStorage: TokenStorage;
  redirect?: (() => void) | undefined;
}

/** Signs the user out and redirects once the server session is over, because a
 *  reload would cut that request. A guest stays put and keeps the session: this
 *  also runs after a refresh that worked, and a guest has no other credential. */
export async function performSessionLogout({
  authApi,
  authStore,
  tokenStorage,
  redirect,
}: PerformSessionLogoutDeps): Promise<void> {
  const { user } = authStore.getState();
  tokenStorage.clearTokens();
  if (user && !user.isAnonymous) {
    await authApi?.logout();
  }
  authStore.getState().logout();
  if (!user?.isAnonymous) {
    redirect?.();
  }
}

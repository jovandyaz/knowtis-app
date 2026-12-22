import {
  parseTokenSubject,
  readPersistedAuth,
  type AuthStoreInstance,
  type AuthUserProfile,
  type TokenStorage,
} from '@jovandyaz/auth-react';

import type {
  ConfirmSessionOwner,
  IHttpClient,
  RefreshTokenVault,
  SessionRequest,
} from '@knowtis/api-client';

import {
  clearAnonymousSession,
  getAnonymousUserId,
  guestProfile,
  persistAnonymousMarker,
} from './anonymous-identity';
import { AUTH_STORAGE_KEY } from './constants';
import { reloadApp } from './reload-app';

export interface SessionContext {
  httpClient: IHttpClient;
  tokenStorage: TokenStorage;
  authStore: AuthStoreInstance;
  refreshTokenVault?: RefreshTokenVault | undefined;
}

function persistedUserId(): string | null {
  const id = readPersistedAuth(AUTH_STORAGE_KEY)?.user?.['id'];
  return typeof id === 'string' ? id : null;
}

/** Another tab can sign in after this one read the storage. With nobody on
 *  screen yet, this tab opens as that user. */
export async function adoptPersistedUser(
  authStore: AuthStoreInstance
): Promise<void> {
  if (
    !authStore.getState().user &&
    readPersistedAuth(AUTH_STORAGE_KEY)?.isAuthenticated
  ) {
    await authStore.persist.rehydrate();
  }
}

/** Call it before waiting for the session lock. Under the lock, the result tells
 *  whether another tab changed the user meanwhile, so the credential is not this
 *  tab's to replace or to end: the owner counter of the lock sees one tab only. */
export function watchOtherTabs(): () => boolean {
  const before = persistedUserId();
  return () => persistedUserId() !== before;
}

/** The refresh that opened the token worked, so no answer here, not even a 4xx,
 *  says anything against the credential: every failure is `unavailable`. */
async function readSessionOwner(
  httpClient: IHttpClient,
  accessToken: string,
  request: SessionRequest
): Promise<AuthUserProfile> {
  try {
    const { user } = await httpClient.get<{ user: AuthUserProfile }>(
      '/auth/me',
      { ...request, headers: { Authorization: `Bearer ${accessToken}` } }
    );
    return user;
  } catch (cause) {
    throw new Error('The owner of the session could not be read', { cause });
  }
}

/** Shows whoever the token of a refresh belongs to. The stored credential can
 *  change hands behind the user on screen: another tab signs in, or the app dies
 *  between writing the Keychain and web storage. A tab that showed someone else
 *  reloads, and the request that asked for the refresh fails with it. */
export function followTokenOwner({
  httpClient,
  tokenStorage,
  authStore,
  refreshTokenVault,
}: SessionContext): ConfirmSessionOwner {
  const { user: shown } = authStore.getState();

  return async (accessToken, request) => {
    const knownId = shown?.id ?? getAnonymousUserId();
    const owner =
      knownId !== null && knownId === parseTokenSubject(accessToken)
        ? (shown ?? guestProfile(knownId))
        : await readSessionOwner(httpClient, accessToken, request);

    if (shown && !authStore.getState().user) {
      throw new Error('The user signed out during the refresh');
    }
    const isReplaced = shown !== null && shown.id !== owner.id;
    if (isReplaced) {
      tokenStorage.clearTokens();
    }
    if (owner !== shown) {
      authStore.getState().setUser(owner);
    }
    if (owner.isAnonymous) {
      persistAnonymousMarker(owner.id);
    } else {
      clearAnonymousSession();
    }
    if (isReplaced && !refreshTokenVault) {
      if (persistedUserId() === owner.id) {
        reloadApp();
      }
      throw new Error('Another tab replaced the session of this one');
    }
  };
}

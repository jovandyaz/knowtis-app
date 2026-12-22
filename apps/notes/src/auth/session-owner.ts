import {
  parseTokenSubject,
  readPersistedAuth,
  type AuthStoreInstance,
  type AuthUserProfile,
  type TokenStorage,
} from '@jovandyaz/auth-react';

import {
  isSignOutRequested,
  type ConfirmSessionOwner,
  type IHttpClient,
  type RefreshTokenVault,
  type SessionRequest,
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

/** Whether this browser belongs to somebody else than the user on screen. A tab
 *  keeps its user when another one signs in as a different one, until its next
 *  refresh. */
export function isShownUserReplaced(authStore: AuthStoreInstance): boolean {
  const ownerId = persistedUserId();
  return ownerId !== null && ownerId !== authStore.getState().user?.id;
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

async function resolveTokenOwner(
  httpClient: IHttpClient,
  shown: AuthUserProfile | null,
  accessToken: string,
  request: SessionRequest
): Promise<AuthUserProfile> {
  const knownId = shown?.id ?? getAnonymousUserId();
  if (knownId !== null && knownId === parseTokenSubject(accessToken)) {
    return shown ?? guestProfile(knownId);
  }
  return readSessionOwner(httpClient, accessToken, request);
}

/** Another tab holds the session now. This one reloads to open as the user that
 *  tab persisted, and whatever asked for the session fails. Reload only when
 *  that user is persisted: a browser that stores nothing would reload forever. */
export function yieldToOtherTab(shouldReload: boolean): never {
  if (shouldReload) {
    reloadApp();
  }
  throw new Error('Another tab replaced the session of this one');
}

function showOwner(
  { tokenStorage, authStore, refreshTokenVault }: SessionContext,
  shown: AuthUserProfile | null,
  owner: AuthUserProfile
): void {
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
    yieldToOtherTab(persistedUserId() === owner.id);
  }
}

/** Shows whoever the token of a refresh belongs to. The stored credential can
 *  change hands behind the user on screen: another tab signs in, or the app dies
 *  between writing the Keychain and web storage. The user on screen is the one
 *  at the time of this call, so call it when the refresh is asked for: a sign-out
 *  while the refresh waits or runs then shows, and fails it. */
export function followTokenOwner(context: SessionContext): ConfirmSessionOwner {
  const { httpClient, authStore } = context;
  const { user: shown } = authStore.getState();

  return async (accessToken, request) => {
    const owner = await resolveTokenOwner(
      httpClient,
      shown,
      accessToken,
      request
    );
    const isUserGone = shown !== null && authStore.getState().user === null;
    if (isUserGone || isSignOutRequested()) {
      throw new Error('The user signed out during the refresh');
    }
    showOwner(context, shown, owner);
  };
}

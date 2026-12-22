import {
  readPersistedAuth,
  type AuthStoreInstance,
  type TokenStorage,
} from '@jovandyaz/auth-react';

import {
  classifyRefreshFailure,
  httpClient,
  replaceSession,
  rotateSessionTokens,
  withSessionLock,
  type RefreshTokenVault,
  type SessionRequest,
} from '@knowtis/api-client';

import {
  clearAnonymousSession,
  guestProfile,
  persistAnonymousMarker,
  readStoredMarker,
} from './anonymous-identity';
import { AUTH_STORAGE_KEY } from './constants';
import { SessionExpiredError } from './init-auth';
import { reloadApp } from './reload-app';
import { followTokenOwner, watchOtherTabs } from './session-owner';

export interface AnonymousSessionResponse {
  user: { id: string; name: string; isAnonymous: boolean };
  accessToken: string;
  refreshToken?: string;
}

let inflightBoot: Promise<void> | null = null;

function wasPreviouslyRegistered(): boolean {
  const snapshot = readPersistedAuth(AUTH_STORAGE_KEY);
  return snapshot?.user != null && snapshot.user.isAnonymous !== true;
}

/** An account without an access token is left to `runInitAuth`; a guest with one
 *  needs no refresh, though every navigation asks for the session again. */
function hasSession(
  tokenStorage: TokenStorage,
  authStore: AuthStoreInstance
): boolean {
  const { isAuthenticated, user } = authStore.getState();
  return isAuthenticated && (!user?.isAnonymous || tokenStorage.hasTokens());
}

/** Single source of truth for creating a fresh anonymous session via the server.
 *  Takes no session lock, so every caller holds it.
 *  Only a non-sensitive continuity marker is persisted — the access token stays
 *  in memory and the refresh token lives in the HttpOnly cookie, or in the
 *  vault when the native app gets it in the body. */
export async function createAnonymousSession(
  tokenStorage: TokenStorage,
  authStore: AuthStoreInstance,
  request: SessionRequest,
  refreshTokenVault?: RefreshTokenVault,
  legacyToken?: string
): Promise<AnonymousSessionResponse> {
  const response = await httpClient.post<AnonymousSessionResponse>(
    '/auth/anonymous',
    legacyToken ? { anonymousToken: legacyToken } : {},
    request
  );
  await replaceSession(response, tokenStorage, refreshTokenVault);
  const { id, name } = response.user;
  authStore.getState().setUser(guestProfile(id, name));
  persistAnonymousMarker(id);
  return response;
}

/** Restores the stored session or creates an anonymous one. The restored one is
 *  registered when a native app finds an account's token in its vault. Throws
 *  SessionExpiredError if the persisted snapshot was a registered user (avoids
 *  silent demotion). */
export async function initAnonymousSession(
  tokenStorage: TokenStorage,
  authStore: AuthStoreInstance,
  refreshTokenVault?: RefreshTokenVault
): Promise<void> {
  if (hasSession(tokenStorage, authStore)) {
    return;
  }
  const isTakenByAnotherTab = watchOtherTabs();
  inflightBoot ??= withSessionLock(async (request) => {
    if (hasSession(tokenStorage, authStore)) {
      return;
    }
    const isRestored = await restoreStoredSession(
      tokenStorage,
      authStore,
      request,
      refreshTokenVault
    );
    if (isRestored) {
      return;
    }
    if (isTakenByAnotherTab()) {
      reloadApp();
      return;
    }
    clearAnonymousSession();
    if (wasPreviouslyRegistered()) {
      throw new SessionExpiredError();
    }
    await createAnonymousSession(
      tokenStorage,
      authStore,
      request,
      refreshTokenVault
    );
  })
    .catch((error: unknown) => {
      if (error instanceof SessionExpiredError) {
        throw error;
      }
      console.warn('[AnonymousSession] No session opened:', error);
      authStore.getState().setLoading(false);
    })
    .finally(() => {
      inflightBoot = null;
    });
  return inflightBoot;
}

/** Resolves false when there is nothing to restore or the API refuses it. iOS
 *  can clear web storage while the Keychain keeps the token, so on native the
 *  token is worth trying without a marker. */
async function restoreStoredSession(
  tokenStorage: TokenStorage,
  authStore: AuthStoreInstance,
  request: SessionRequest,
  refreshTokenVault: RefreshTokenVault | undefined
): Promise<boolean> {
  const marker = readStoredMarker();
  if (!marker && (!refreshTokenVault || wasPreviouslyRegistered())) {
    return false;
  }
  try {
    if (marker?.legacyAccessToken) {
      await createAnonymousSession(
        tokenStorage,
        authStore,
        request,
        refreshTokenVault,
        marker.legacyAccessToken
      );
    } else {
      await rotateSessionTokens(
        httpClient,
        tokenStorage,
        request,
        refreshTokenVault,
        followTokenOwner({
          httpClient,
          tokenStorage,
          authStore,
          refreshTokenVault,
        })
      );
    }
    return true;
  } catch (error) {
    if (classifyRefreshFailure(error) === 'unavailable') {
      throw error;
    }
    console.warn('[AnonymousSession] Stored session refused:', error);
    return false;
  }
}

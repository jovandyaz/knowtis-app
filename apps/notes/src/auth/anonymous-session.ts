import {
  readPersistedAuth,
  type AuthStoreInstance,
  type AuthUserProfile,
  type TokenStorage,
} from '@jovandyaz/auth-react';

import {
  classifyRefreshFailure,
  httpClient,
  markSessionOwnerChange,
  refreshSessionTokens,
  sessionRequestOptions,
  withSameSessionOwner,
  writeRefreshToken,
  type IHttpClient,
  type RefreshFailure,
  type RefreshTokenVault,
} from '@knowtis/api-client';
import { safeLocalStorage } from '@knowtis/shared-util';

import { ANON_STORAGE_KEY, AUTH_STORAGE_KEY } from './constants';
import { SessionExpiredError } from './init-auth';

interface StoredAnonymousMarker {
  userId: string;
  expiresAt: number;
  legacyAccessToken?: string;
}

export interface AnonymousSessionResponse {
  user: { id: string; name: string; isAnonymous: boolean };
  accessToken: string;
  refreshToken?: string;
}

type RestoreOutcome = 'restored' | RefreshFailure;

const ANON_MARKER_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function wasPreviouslyRegistered(): boolean {
  const snapshot = readPersistedAuth(AUTH_STORAGE_KEY);
  return snapshot?.user != null && snapshot.user.isAnonymous !== true;
}

function setAnonymousUser(
  authStore: AuthStoreInstance,
  userId: string,
  name = ''
): void {
  authStore.getState().setUser({
    id: userId,
    email: '',
    name,
    avatarUrl: null,
    isAnonymous: true,
  });
}

/** Single source of truth for creating a fresh anonymous session via the server.
 *  Takes no session lock, so every caller holds it.
 *  Only a non-sensitive continuity marker is persisted — the access token stays
 *  in memory and the refresh token lives in the HttpOnly cookie, or in the
 *  vault when the native app gets it in the body. */
export async function createAnonymousSession(
  tokenStorage: TokenStorage,
  authStore: AuthStoreInstance,
  refreshTokenVault?: RefreshTokenVault,
  legacyToken?: string
): Promise<AnonymousSessionResponse> {
  const response = await httpClient.post<AnonymousSessionResponse>(
    '/auth/anonymous',
    legacyToken ? { anonymousToken: legacyToken } : {},
    sessionRequestOptions()
  );
  if (refreshTokenVault) {
    await writeRefreshToken(refreshTokenVault, response.refreshToken);
  }
  markSessionOwnerChange();
  tokenStorage.setAccessToken(response.accessToken);
  setAnonymousUser(authStore, response.user.id, response.user.name);
  persistAnonymousMarker(response.user.id);
  return response;
}

/** Whose session `accessToken` opened. A 401 here starts no refresh, so it can
 *  run under the session lock. */
export async function fetchSessionUser(
  client: IHttpClient,
  accessToken: string
): Promise<AuthUserProfile> {
  const { user } = await client.get<{ user: AuthUserProfile }>('/auth/me', {
    ...sessionRequestOptions(),
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  return user;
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
  const { isAuthenticated, user } = authStore.getState();

  if (isAuthenticated && !user?.isAnonymous) {
    return;
  }

  const outcome = await restoreStoredSession(
    tokenStorage,
    authStore,
    refreshTokenVault
  );
  if (outcome === 'restored') {
    return;
  }
  if (outcome === 'unavailable') {
    authStore.getState().setLoading(false);
    return;
  }
  safeLocalStorage.removeItem(ANON_STORAGE_KEY);

  const latest = authStore.getState();
  if (latest.isAuthenticated && !latest.user?.isAnonymous) {
    return;
  }

  if (wasPreviouslyRegistered()) {
    throw new SessionExpiredError();
  }

  try {
    await withSameSessionOwner(() =>
      createAnonymousSession(tokenStorage, authStore, refreshTokenVault)
    );
  } catch (error) {
    console.warn('[AnonymousSession] Failed to create session:', error);
    authStore.getState().setLoading(false);
  }
}

async function restoreStoredSession(
  tokenStorage: TokenStorage,
  authStore: AuthStoreInstance,
  refreshTokenVault: RefreshTokenVault | undefined
): Promise<RestoreOutcome> {
  const marker = readStoredMarker();
  if (marker?.legacyAccessToken) {
    return migrateLegacySession(
      marker.legacyAccessToken,
      tokenStorage,
      authStore,
      refreshTokenVault
    );
  }
  if (marker) {
    return restoreSessionViaRefresh(
      marker,
      tokenStorage,
      authStore,
      refreshTokenVault
    );
  }
  if (refreshTokenVault && !wasPreviouslyRegistered()) {
    return restoreSessionFromVault(tokenStorage, authStore, refreshTokenVault);
  }
  return 'rejected';
}

async function migrateLegacySession(
  legacyToken: string,
  tokenStorage: TokenStorage,
  authStore: AuthStoreInstance,
  refreshTokenVault: RefreshTokenVault | undefined
): Promise<RestoreOutcome> {
  try {
    await withSameSessionOwner(() =>
      createAnonymousSession(
        tokenStorage,
        authStore,
        refreshTokenVault,
        legacyToken
      )
    );
    return 'restored';
  } catch (error) {
    console.warn('[AnonymousSession] Legacy session migration failed:', error);
    return classifyRefreshFailure(error);
  }
}

async function restoreSessionViaRefresh(
  marker: StoredAnonymousMarker,
  tokenStorage: TokenStorage,
  authStore: AuthStoreInstance,
  refreshTokenVault: RefreshTokenVault | undefined
): Promise<RestoreOutcome> {
  try {
    await refreshSessionTokens(httpClient, tokenStorage, refreshTokenVault);
    if (!authStore.getState().isAuthenticated) {
      setAnonymousUser(authStore, marker.userId);
    }
    persistAnonymousMarker(marker.userId);
    return 'restored';
  } catch (error) {
    console.warn('[AnonymousSession] Session refresh failed:', error);
    return classifyRefreshFailure(error);
  }
}

/** iOS can clear web storage while the Keychain keeps the token, so only the API
 *  knows whose session it is. Once the refresh worked the credential is good,
 *  and a profile that cannot be read says nothing against it. */
async function restoreSessionFromVault(
  tokenStorage: TokenStorage,
  authStore: AuthStoreInstance,
  refreshTokenVault: RefreshTokenVault
): Promise<RestoreOutcome> {
  let accessToken: string;
  try {
    ({ accessToken } = await refreshSessionTokens(
      httpClient,
      tokenStorage,
      refreshTokenVault
    ));
  } catch (error) {
    console.warn('[AnonymousSession] No session restored:', error);
    return classifyRefreshFailure(error);
  }
  try {
    const user = await fetchSessionUser(httpClient, accessToken);
    const current = authStore.getState().user;
    if (current && !current.isAnonymous) {
      return 'restored';
    }
    authStore.getState().setUser(user);
    if (user.isAnonymous) {
      persistAnonymousMarker(user.id);
    }
    return 'restored';
  } catch (error) {
    console.warn('[AnonymousSession] Restored session not readable:', error);
    return 'unavailable';
  }
}

export function persistAnonymousMarker(userId: string): void {
  safeLocalStorage.setItem(
    ANON_STORAGE_KEY,
    JSON.stringify({ userId, expiresAt: Date.now() + ANON_MARKER_TTL_MS })
  );
}

function readStoredMarker(): StoredAnonymousMarker | null {
  const stored = safeLocalStorage.getItem(ANON_STORAGE_KEY);
  if (!stored) {
    return null;
  }
  let parsed: Partial<StoredAnonymousMarker> & { accessToken?: unknown };
  try {
    parsed = JSON.parse(stored) as Partial<StoredAnonymousMarker> & {
      accessToken?: unknown;
    };
  } catch (error) {
    console.warn('[AnonymousSession] Failed to parse stored session', error);
    safeLocalStorage.removeItem(ANON_STORAGE_KEY);
    return null;
  }
  if (
    typeof parsed.userId !== 'string' ||
    typeof parsed.expiresAt !== 'number' ||
    parsed.expiresAt < Date.now()
  ) {
    safeLocalStorage.removeItem(ANON_STORAGE_KEY);
    return null;
  }
  return {
    userId: parsed.userId,
    expiresAt: parsed.expiresAt,
    ...(typeof parsed.accessToken === 'string' &&
      parsed.accessToken && { legacyAccessToken: parsed.accessToken }),
  };
}

export function getAnonymousUserId(): string | null {
  const stored = safeLocalStorage.getItem(ANON_STORAGE_KEY);
  if (!stored) {
    return null;
  }
  try {
    const parsed = JSON.parse(stored) as Partial<StoredAnonymousMarker>;
    if (
      typeof parsed.userId !== 'string' ||
      typeof parsed.expiresAt !== 'number' ||
      parsed.expiresAt < Date.now()
    ) {
      return null;
    }
    return parsed.userId;
  } catch (error) {
    console.warn('[AnonymousSession] Failed to parse stored session', error);
    return null;
  }
}

export function clearAnonymousSession(): void {
  safeLocalStorage.removeItem(ANON_STORAGE_KEY);
}

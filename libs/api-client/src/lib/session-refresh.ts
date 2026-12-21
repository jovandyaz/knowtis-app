import type { AuthTokens } from '@jovandyaz/auth';
import type { TokenStorage } from '@jovandyaz/auth-react';

import { ApiClientError, type IHttpClient } from './http-client';
import { classifyRefreshFailure } from './refresh-failure';

/** Web Lock name shared by every refresh path so refreshes serialize across
 *  tabs of the same browser. */
export const AUTH_REFRESH_LOCK = 'knowtis-auth-refresh';

let inflightRefresh: Promise<AuthTokens> | null = null;

/** Stores the refresh token for a client that gets it in the body, not a cookie. */
export interface RefreshTokenVault {
  read(): Promise<string | null>;
  write(token: string): Promise<void>;
  clear(): Promise<void>;
}

/** Runs `task` while holding the cross-tab refresh lock; falls back to a direct
 *  call where the Web Locks API is unavailable. */
export function withAuthRefreshLock<T>(task: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request(AUTH_REFRESH_LOCK, task) as Promise<T>;
  }
  return task();
}

/** In-tab single-flight plus the cross-tab lock, so concurrent callers and
 *  sibling tabs never consume the rotating refresh token twice. */
export function refreshSessionTokens(
  httpClient: IHttpClient,
  tokenStorage: TokenStorage,
  vault?: RefreshTokenVault
): Promise<AuthTokens> {
  if (inflightRefresh) {
    return inflightRefresh;
  }
  inflightRefresh = withAuthRefreshLock(() =>
    vault
      ? rotateVaultTokens(httpClient, tokenStorage, vault)
      : rotateCookieTokens(httpClient, tokenStorage)
  ).finally(() => {
    inflightRefresh = null;
  });
  return inflightRefresh;
}

async function rotateCookieTokens(
  httpClient: IHttpClient,
  tokenStorage: TokenStorage
): Promise<AuthTokens> {
  const tokens = await httpClient.post<AuthTokens>(
    '/auth/refresh',
    {},
    { skipAuth: true }
  );
  tokenStorage.setAccessToken(tokens.accessToken);
  return tokens;
}

/** Fails like the cookie flow when the vault is empty, and resolves only once
 *  the rotated token is stored: the one it replaced is already spent. */
async function rotateVaultTokens(
  httpClient: IHttpClient,
  tokenStorage: TokenStorage,
  vault: RefreshTokenVault
): Promise<AuthTokens> {
  const refreshToken = await vault.read();
  if (!refreshToken) {
    throw new ApiClientError('Refresh token is required', 400);
  }
  let tokens: AuthTokens;
  try {
    tokens = await httpClient.post<AuthTokens>(
      '/auth/refresh',
      { refreshToken },
      { skipAuth: true }
    );
  } catch (error) {
    if (classifyRefreshFailure(error) === 'rejected') {
      await vault.clear();
    }
    throw error;
  }
  await vault.write(tokens.refreshToken);
  tokenStorage.setAccessToken(tokens.accessToken);
  return tokens;
}

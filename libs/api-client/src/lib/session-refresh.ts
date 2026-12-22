import { AuthErrorCodes, type AuthTokens } from '@jovandyaz/auth';
import type { TokenStorage } from '@jovandyaz/auth-react';

import { ApiClientError, type IHttpClient } from './http-client';
import { classifyRefreshFailure } from './refresh-failure';

/** Web Lock name shared by every operation on the session credential so they
 *  serialize across tabs of the same browser. */
const SESSION_LOCK_NAME = 'knowtis-auth-refresh';
const SESSION_REQUEST_TIMEOUT_MS = 30_000;
const AUTH_ERROR_CODES: ReadonlySet<string | undefined> = new Set(
  Object.values(AuthErrorCodes)
);

let inflightRefresh: Promise<AuthTokens> | null = null;
let sessionQueue: Promise<unknown> = Promise.resolve();
let sessionOwner = 0;

export interface RefreshTokenVault {
  read(): Promise<string | null>;
  write(token: string): Promise<void>;
  clear(): Promise<void>;
}

/** A native response without a refresh token means the server took the cookie
 *  flow; storing nothing would sign the user out at the next refresh, long
 *  after the cause, so the response is refused here instead. */
export async function writeRefreshToken(
  vault: RefreshTokenVault,
  refreshToken: string | undefined
): Promise<void> {
  if (!refreshToken) {
    throw new Error('The native session response carried no refresh token');
  }
  await vault.write(refreshToken);
}

function withCrossTabLock<T>(task: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request(SESSION_LOCK_NAME, task) as Promise<T>;
  }
  return task();
}

/** Runs `task` once every operation queued before it has settled: in this tab
 *  always, and across tabs where the Web Locks API exists. Not re-entrant, so a
 *  task that awaits another locked operation never finishes. */
export function withSessionLock<T>(task: () => Promise<T>): Promise<T> {
  const run = sessionQueue.then(() => withCrossTabLock(task));
  sessionQueue = run.catch(() => undefined);
  return run;
}

/** Call it under the session lock once a login, a register, a logout or a new
 *  guest has replaced the session. */
export function markSessionOwnerChange(): void {
  sessionOwner += 1;
}

/** `withSessionLock` for work that belongs to the current session: it gives up,
 *  as `unavailable`, when another one took its place while it waited. */
export function withSameSessionOwner<T>(task: () => Promise<T>): Promise<T> {
  const owner = sessionOwner;
  return withSessionLock(async () => {
    if (sessionOwner !== owner) {
      throw new Error('The session changed hands while the operation waited');
    }
    return task();
  });
}

/** What every request made under the session lock needs: a 401 must not start a
 *  refresh that waits for that same lock, and a server that never answers must
 *  not keep the user from signing out. */
export function sessionRequestOptions(): {
  skipAuth: true;
  signal: AbortSignal;
} {
  return {
    skipAuth: true,
    signal: AbortSignal.timeout(SESSION_REQUEST_TIMEOUT_MS),
  };
}

/** In-tab single-flight plus the session lock, so concurrent callers and
 *  sibling tabs never consume the rotating refresh token twice. */
export function refreshSessionTokens(
  httpClient: IHttpClient,
  tokenStorage: TokenStorage,
  vault?: RefreshTokenVault
): Promise<AuthTokens> {
  if (inflightRefresh) {
    return inflightRefresh;
  }
  inflightRefresh = withSameSessionOwner(() =>
    rotateSessionTokens(httpClient, tokenStorage, vault)
  ).finally(() => {
    inflightRefresh = null;
  });
  return inflightRefresh;
}

/** The refresh itself, for an operation that already holds the session lock. */
export function rotateSessionTokens(
  httpClient: IHttpClient,
  tokenStorage: TokenStorage,
  vault?: RefreshTokenVault
): Promise<AuthTokens> {
  return vault
    ? rotateVaultTokens(httpClient, tokenStorage, vault)
    : rotateCookieTokens(httpClient, tokenStorage);
}

/** Has no timeout: the cookie of an abandoned refresh is already spent, and only
 *  a native session recovers from presenting it again. */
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

function isRefusedByAuthApi(error: unknown): boolean {
  return (
    ApiClientError.isApiClientError(error) && AUTH_ERROR_CODES.has(error.code)
  );
}

/** Fails like the cookie flow when the vault is empty, and resolves only once
 *  the rotated token is stored: the one it replaced is already spent. Clearing
 *  the vault cannot be undone, so it takes a refusal the API signed with one of
 *  its codes; a bare 4xx may come from a proxy and counts as `unavailable`. */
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
      sessionRequestOptions()
    );
  } catch (error) {
    if (classifyRefreshFailure(error) === 'unavailable') {
      throw error;
    }
    if (!isRefusedByAuthApi(error)) {
      throw new Error('The refresh was refused without an auth error code', {
        cause: error,
      });
    }
    await vault.clear();
    throw error;
  }
  await writeRefreshToken(vault, tokens.refreshToken);
  tokenStorage.setAccessToken(tokens.accessToken);
  return tokens;
}

import { AuthErrorCodes, type AuthTokens } from '@jovandyaz/auth';
import type { TokenStorage } from '@jovandyaz/auth-react';

import { ApiClientError, type IHttpClient } from './http-client';
import { classifyRefreshFailure } from './refresh-failure';
import { isSignOutRequested, settleSignOut } from './sign-out-request';

/** Web Lock name shared by every operation on the session credential so they
 *  serialize across tabs of the same browser. */
const SESSION_LOCK_NAME = 'knowtis-auth-refresh';
const SESSION_OPERATION_TIMEOUT_MS = 30_000;
const COOKIE_REFRESH_TIMEOUT_MS = 10_000;
const SPENT_COOKIE_GRACE_MS = 30_000;
const NO_RESPONSE = 0;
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

/** What every request made under the session lock is sent with: a 401 must not
 *  start a refresh that waits for that same lock, and all the requests of one
 *  operation share its deadline, so a server that never answers cannot keep the
 *  user from signing out. */
export interface SessionRequest {
  skipAuth: true;
  signal: AbortSignal;
}

export type SessionTask<T> = (request: SessionRequest) => Promise<T>;

/** Sees the access token of a refresh before anything can use it. A rejection
 *  fails the refresh and leaves the rotated credential stored. */
export type ConfirmSessionOwner = (
  accessToken: string,
  request: SessionRequest
) => Promise<void>;

/** A browser may deny the lock, and then the task runs without it, as where the
 *  API does not exist. A task that did start never runs again. */
async function withCrossTabLock<T>(task: () => Promise<T>): Promise<T> {
  if (typeof navigator === 'undefined' || !navigator.locks) {
    return task();
  }
  let started = false;
  try {
    return (await navigator.locks.request(SESSION_LOCK_NAME, () => {
      started = true;
      return task();
    })) as T;
  } catch (error) {
    if (started) {
      throw error;
    }
    console.warn('[session] Web Lock refused, going on without it:', error);
    return task();
  }
}

/** Runs `task` once every operation queued before it has settled: in this tab
 *  always, and across tabs where the Web Locks API exists. Not re-entrant, so a
 *  task that awaits another locked operation never finishes. */
export function withSessionLock<T>(task: SessionTask<T>): Promise<T> {
  const run = sessionQueue.then(() =>
    withCrossTabLock(() =>
      task({
        skipAuth: true,
        signal: AbortSignal.timeout(SESSION_OPERATION_TIMEOUT_MS),
      })
    )
  );
  sessionQueue = run.catch(() => undefined);
  return run;
}

/** Call it under the session lock once a logout has ended the session.
 *  `replaceSession` does it for a login, a register or a new guest. */
export function markSessionOwnerChange(): void {
  sessionOwner += 1;
}

/** `withSessionLock` for work that belongs to the current session: it gives up,
 *  as `unavailable`, when another one of this tab took its place while it
 *  waited. */
export function withSameSessionOwner<T>(task: SessionTask<T>): Promise<T> {
  const owner = sessionOwner;
  return withSessionLock(async (request) => {
    if (sessionOwner !== owner) {
      throw new Error('The session changed hands while the operation waited');
    }
    return task(request);
  });
}

/** Makes a login, a register or a new guest the session of this device. Takes no
 *  lock, so every caller holds it. */
export async function replaceSession(
  tokens: { accessToken: string; refreshToken?: string | undefined },
  tokenStorage: TokenStorage,
  vault?: RefreshTokenVault
): Promise<void> {
  if (vault) {
    await storeRefreshToken(vault, tokens.refreshToken);
  }
  settleSignOut();
  markSessionOwnerChange();
  tokenStorage.setAccessToken(tokens.accessToken);
}

/** In-tab single-flight plus the session lock, so concurrent callers and
 *  sibling tabs never consume the rotating refresh token twice. */
export function refreshSessionTokens(
  httpClient: IHttpClient,
  tokenStorage: TokenStorage,
  vault?: RefreshTokenVault,
  confirmOwner?: ConfirmSessionOwner
): Promise<AuthTokens> {
  if (inflightRefresh) {
    return inflightRefresh;
  }
  inflightRefresh = withSameSessionOwner((request) =>
    rotateSessionTokens(httpClient, tokenStorage, request, vault, confirmOwner)
  ).finally(() => {
    inflightRefresh = null;
  });
  return inflightRefresh;
}

/** The refresh itself, for an operation that already holds the session lock. */
export async function rotateSessionTokens(
  httpClient: IHttpClient,
  tokenStorage: TokenStorage,
  request: SessionRequest,
  vault?: RefreshTokenVault,
  confirmOwner?: ConfirmSessionOwner
): Promise<AuthTokens> {
  const tokens = vault
    ? await rotateVaultToken(httpClient, request, vault)
    : await rotateCookie(httpClient);
  await confirmOwner?.(tokens.accessToken, request);
  tokenStorage.setAccessToken(tokens.accessToken);
  return tokens;
}

function refuseAfterSignOut(): void {
  if (isSignOutRequested()) {
    throw new ApiClientError('The user signed out of this session', 401);
  }
}

/** A refresh nobody answered may still have spent the cookie. The API accepts it
 *  again for 30 seconds and then takes it for a stolen one, so the retry goes
 *  out only if it ends within them: a suspended tab notices its timeout late. */
async function rotateCookie(httpClient: IHttpClient): Promise<AuthTokens> {
  const sentAt = Date.now();
  try {
    return await postCookieRefresh(httpClient);
  } catch (error) {
    const isUnanswered =
      ApiClientError.isApiClientError(error) && error.status === NO_RESPONSE;
    const retryEndsAt = Date.now() + COOKIE_REFRESH_TIMEOUT_MS;
    if (isUnanswered && retryEndsAt < sentAt + SPENT_COOKIE_GRACE_MS) {
      return postCookieRefresh(httpClient);
    }
    throw error;
  }
}

async function postCookieRefresh(httpClient: IHttpClient): Promise<AuthTokens> {
  refuseAfterSignOut();
  return httpClient.post<AuthTokens>(
    '/auth/refresh',
    {},
    {
      skipAuth: true,
      signal: AbortSignal.timeout(COOKIE_REFRESH_TIMEOUT_MS),
    }
  );
}

/** A native response without a refresh token means the server took the cookie
 *  flow; storing nothing would sign the user out at the next refresh, long
 *  after the cause, so the response is refused here instead. */
async function storeRefreshToken(
  vault: RefreshTokenVault,
  refreshToken: string | undefined
): Promise<void> {
  if (!refreshToken) {
    throw new Error('The native session response carried no refresh token');
  }
  await vault.write(refreshToken);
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
async function rotateVaultToken(
  httpClient: IHttpClient,
  request: SessionRequest,
  vault: RefreshTokenVault
): Promise<AuthTokens> {
  const refreshToken = await vault.read();
  if (!refreshToken) {
    throw new ApiClientError('Refresh token is required', 400);
  }
  refuseAfterSignOut();
  let tokens: AuthTokens;
  try {
    tokens = await httpClient.post<AuthTokens>(
      '/auth/refresh',
      { refreshToken },
      request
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
  await storeRefreshToken(vault, tokens.refreshToken);
  return tokens;
}

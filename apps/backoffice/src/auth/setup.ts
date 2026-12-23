import { ROUTES } from '@/config/routes.config';
import {
  createAuthStore,
  createCrossTabSync,
  createTokenStorage,
} from '@jovandyaz/auth-react';
import type { AuthUserProfile } from '@jovandyaz/auth-react';

import { classifyRefreshFailure, httpClient } from '@knowtis/api-client';
import { safeLocalStorage } from '@knowtis/shared-util';

import { createBackofficeAuthApi } from './auth-api-adapter';
import { AUTH_STORAGE_KEY } from './constants';

const SERVER_LOGOUT_TIMEOUT_MS = 5_000;

export const tokenStorage = createTokenStorage();

export const authStore = createAuthStore({
  tokenStorage,
  storageKey: AUTH_STORAGE_KEY,
  storage: safeLocalStorage,
});

httpClient.setTokenProvider(tokenStorage);

export const authApi = createBackofficeAuthApi({ httpClient, tokenStorage });

function serverLogoutTimeout(): Promise<never> {
  return new Promise((_resolve, reject) => {
    setTimeout(
      () => reject(new Error('the server did not answer in time')),
      SERVER_LOGOUT_TIMEOUT_MS
    );
  });
}

export async function performLogout(): Promise<void> {
  try {
    await Promise.race([authApi.logout(), serverLogoutTimeout()]);
  } catch (error) {
    console.warn('[backoffice-auth] server logout failed', error);
  }
  authStore.getState().logout();
  window.location.assign(ROUTES.LOGIN);
}

// A suspended tab hears of the logout late, maybe after the next login and
// before it can read that login from storage. Only a reload is safe then: the
// server call would revoke the new session, and a store write would erase it.
createCrossTabSync({
  storageKey: AUTH_STORAGE_KEY,
  onLogoutDetected: () => window.location.reload(),
});

httpClient.setRefreshTokenCallback(async () => {
  try {
    const tokens = await authApi.refreshToken();
    return tokens.accessToken;
  } catch (error) {
    if (classifyRefreshFailure(error) === 'unavailable') {
      throw error;
    }
    console.warn(
      '[backoffice-auth] refresh credential rejected, logging out',
      error
    );
    authStore.getState().logout();
    return null;
  }
});

export async function syncUserProfile(): Promise<AuthUserProfile> {
  const profile = await authApi.getProfile();
  authStore.getState().setUser(profile);
  return profile;
}

/**
 * Restores the session on app start: silent refresh, then profile (with role).
 * No persisted session → skip the refresh (it would 400 on anonymous cold boot).
 */
export async function initAuth(): Promise<void> {
  if (!authStore.getState().isAuthenticated) {
    return;
  }
  try {
    if (!tokenStorage.hasTokens()) {
      await authApi.refreshToken();
    }
    await syncUserProfile();
  } catch (error) {
    console.warn('[backoffice-auth] session restore failed', error);
    if (classifyRefreshFailure(error) === 'unavailable') {
      // Another tab may sign in before the next attempt, which must then ask
      // the cookie whose session this is.
      tokenStorage.clearTokens();
      throw error;
    }
    authStore.getState().logout();
  }
}

let initAuthPromise: Promise<void> | null = null;

export function initAuthOnce(): Promise<void> {
  initAuthPromise ??= initAuth().catch((error: unknown) => {
    initAuthPromise = null;
    throw error;
  });
  return initAuthPromise;
}

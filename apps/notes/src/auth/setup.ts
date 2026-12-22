import {
  authQueryKeys,
  createAuthStore,
  createCrossTabSync,
  createTokenStorage,
  readPersistedAuth,
} from '@jovandyaz/auth-react';

import {
  agentClient,
  aiClient,
  classifyRefreshFailure,
  httpClient,
  type RefreshOutcome,
  type RefreshTokenVault,
} from '@knowtis/api-client';
import { safeLocalStorage } from '@knowtis/shared-util';

import { setTokenStorage as setCollaborationTokenStorage } from '../collaboration/token-provider';
import { purgeVaultOnFirstLaunch } from '../native/first-launch-vault';
import { createKeychainRefreshTokenVault } from '../native/keychain-refresh-token-vault';
import { nativePlatform } from '../native/platform';
import { initAnonymousSession } from './anonymous-session';
import { createAuthApiAdapter } from './auth-api-adapter';
import { AUTH_STORAGE_KEY } from './constants';
import { syncVerifiedUserFromOtherTab } from './cross-tab-profile-sync';
import { runEnsureGuestSession } from './guest-session';
import { runInitAuth, type InitAuthDeps } from './init-auth';
import { performSessionLogout } from './perform-session-logout';
import { redirectToLoginWithReload } from './redirect-to-login';
import { reloadApp } from './reload-app';

export { SessionExpiredError } from './init-auth';

export const tokenStorage = createTokenStorage();

export const authStore = createAuthStore({
  tokenStorage,
  storageKey: AUTH_STORAGE_KEY,
  storage: safeLocalStorage,
});

setCollaborationTokenStorage(tokenStorage);
aiClient.setTokenProvider(tokenStorage);
agentClient.setTokenProvider(tokenStorage);

// The API takes only the iOS app as a native client, so any other platform
// keeps the cookie flow: a vault there would never receive a refresh token.
function configureNativeClient(): RefreshTokenVault | undefined {
  if (nativePlatform() !== 'ios') {
    return undefined;
  }
  httpClient.setDefaultHeaders({ 'Knowtis-Client': 'ios' });
  return purgeVaultOnFirstLaunch(createKeychainRefreshTokenVault());
}

const refreshTokenVault = configureNativeClient();

export const authApi = createAuthApiAdapter({
  httpClient,
  tokenStorage,
  authStore,
  refreshTokenVault,
  onSessionLost: handleSessionExpired,
});

const initAnonymousSessionWithVault: InitAuthDeps['initAnonymousSession'] = (
  sessionTokenStorage,
  sessionAuthStore
) =>
  initAnonymousSession(
    sessionTokenStorage,
    sessionAuthStore,
    refreshTokenVault
  );

function handleSessionExpired(): void {
  void performSessionLogout({
    authApi,
    authStore,
    redirect: redirectToLoginWithReload,
  });
}

// The sync also reports a tab that opens the app for the first time, because the
// empty state it persists looks like a logout. A suspended tab hears of a logout
// when it wakes up, maybe after the next login, which it must not overwrite.
function handleLogoutInAnotherTab(): void {
  if (!authStore.getState().user) {
    return;
  }
  if (readPersistedAuth(AUTH_STORAGE_KEY)?.isAuthenticated) {
    reloadApp();
    return;
  }
  void performSessionLogout({
    authApi: null,
    authStore,
    redirect: redirectToLoginWithReload,
  });
}

// `@/lib/query-client` imports this module, so the query client is loaded
// lazily to avoid an import cycle.
function invalidateProfileQuery(): void {
  void import('@/lib/query-client').then(({ queryClient }) =>
    queryClient.invalidateQueries({ queryKey: authQueryKeys.profile() })
  );
}

createCrossTabSync({
  storageKey: AUTH_STORAGE_KEY,
  onLogoutDetected: handleLogoutInAnotherTab,
  onVerifiedUserDetected: (verified) => {
    syncVerifiedUserFromOtherTab(verified, {
      user: authStore.getState().user,
      invalidateProfile: invalidateProfileQuery,
    });
  },
});

/** Restores the session or creates an anonymous one. Throws SessionExpiredError
 *  only when the refresh credential is rejected; a server or network failure
 *  resolves with the stored session intact, for the first request to retry. */
export async function initAuth(): Promise<void> {
  await runInitAuth({
    authStore,
    authApi,
    tokenStorage,
    initAnonymousSession: initAnonymousSessionWithVault,
  });
}

/** Resolves false when the visitor must stay read-only. */
export async function ensureGuestSession(): Promise<boolean> {
  return runEnsureGuestSession({
    authStore,
    tokenStorage,
    initAnonymousSession: initAnonymousSessionWithVault,
  });
}

/**
 * Resolves `refreshed` only when the new token is observable afterwards.
 * Distinguishes a dead credential from an unreachable server so a socket can
 * reconnect through a blip instead of tearing the session down.
 */
export async function refreshAccessToken(): Promise<RefreshOutcome> {
  try {
    await authApi.refreshToken();
    return tokenStorage.hasTokens() ? 'refreshed' : 'rejected';
  } catch (error) {
    console.warn('[refreshAccessToken] refresh failed', error);
    return classifyRefreshFailure(error);
  }
}

aiClient.setAuthRefreshHandler(refreshAccessToken);
aiClient.setSessionExpiredHandler(handleSessionExpired);
agentClient.setAuthRefreshHandler(refreshAccessToken);
agentClient.setSessionExpiredHandler(handleSessionExpired);

import type {
  AuthResponse,
  AuthTokens,
  LoginInput,
  RegisterInput,
} from '@jovandyaz/auth';
import {
  parseTokenSubject,
  type AuthApiAdapter,
  type AuthUserProfile,
} from '@jovandyaz/auth-react';

import {
  classifyRefreshFailure,
  markSessionOwnerChange,
  refreshSessionTokens,
  replaceSession,
  rotateSessionTokens,
  withSameSessionOwner,
  withSessionLock,
  type SessionRequest,
} from '@knowtis/api-client';

import {
  clearAnonymousSession,
  getAnonymousUserId,
} from './anonymous-identity';
import { createAnonymousSession } from './anonymous-session';
import { reloadApp } from './reload-app';
import {
  followTokenOwner,
  watchOtherTabs,
  type SessionContext,
} from './session-owner';

interface CreateAuthApiAdapterDeps extends SessionContext {
  onSessionLost?: () => void;
}

interface MigrationFields {
  anonymousUserId: string;
  anonymousToken: string;
}

const DEFAULT_LOGIN_PATH = '/login';
const REVOKE_TIMEOUT_MS = 10_000;

function defaultOnSessionLost(): void {
  if (typeof window === 'undefined') {
    return;
  }
  if (window.location.pathname.startsWith(DEFAULT_LOGIN_PATH)) {
    return;
  }
  window.location.href = DEFAULT_LOGIN_PATH;
}

export function createAuthApiAdapter(
  deps: CreateAuthApiAdapterDeps
): AuthApiAdapter {
  const {
    httpClient,
    tokenStorage,
    authStore,
    refreshTokenVault,
    onSessionLost = defaultOnSessionLost,
  } = deps;

  /** Resolves null when the API refuses the stored session. Any other failure
   *  happened before the credentials were sent, so it must not look like the
   *  answer to them. */
  async function refreshStoredSession(
    request: SessionRequest
  ): Promise<string | null> {
    try {
      const tokens = await rotateSessionTokens(
        httpClient,
        tokenStorage,
        request,
        refreshTokenVault,
        followTokenOwner(deps)
      );
      return tokens.accessToken;
    } catch (cause) {
      if (classifyRefreshFailure(cause) === 'unavailable') {
        throw new Error('The stored session could not be checked', { cause });
      }
      return null;
    }
  }

  /** The guest's notes move only with a token that proves whose they are. A
   *  session that opened without one would replace the guest's credential and
   *  lose them, so a refresh that cannot be judged fails the login. */
  async function anonymousMigrationFields(
    request: SessionRequest
  ): Promise<MigrationFields | null> {
    const { user } = authStore.getState();
    if (user && !user.isAnonymous) {
      return null;
    }
    if (!user && !refreshTokenVault && !getAnonymousUserId()) {
      return null;
    }
    const anonymousToken =
      tokenStorage.getAccessToken() ?? (await refreshStoredSession(request));
    const guest = authStore.getState().user;
    if (!anonymousToken || !guest?.isAnonymous) {
      return null;
    }
    return {
      anonymousUserId: parseTokenSubject(anonymousToken) ?? guest.id,
      anonymousToken,
    };
  }

  /** Persists the user before the lock is free, so a tab that waited for it can
   *  see whose cookie the browser holds. */
  function openSession(
    path: '/auth/login' | '/auth/register',
    input: LoginInput | RegisterInput
  ): Promise<AuthResponse> {
    return withSessionLock(async (request) => {
      const guest = await anonymousMigrationFields(request);
      const response = await httpClient.post<AuthResponse>(
        path,
        { ...input, ...guest },
        request
      );
      await replaceSession(response.tokens, tokenStorage, refreshTokenVault);
      clearAnonymousSession();
      authStore.getState().handleAuthSuccess(response);
      return response;
    });
  }

  async function readTokenToRevoke(): Promise<string | null> {
    try {
      return (await refreshTokenVault?.read()) ?? null;
    } catch (error) {
      console.warn('[AuthApiAdapter] Token to revoke not readable:', error);
      return null;
    }
  }

  /** Forgets the credential first, so nothing that interrupts the server call
   *  brings the session back. */
  async function endSession(onSignedOut: () => void): Promise<void> {
    const refreshToken = await readTokenToRevoke();
    tokenStorage.clearTokens();
    try {
      await refreshTokenVault?.clear();
    } catch (error) {
      console.warn('[AuthApiAdapter] Token left in the vault:', error);
    }
    markSessionOwnerChange();
    const revoke = httpClient.post(
      '/auth/logout',
      refreshToken ? { refreshToken } : {},
      {
        skipAuth: true,
        keepalive: true,
        signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
      }
    );
    onSignedOut();
    try {
      await revoke;
    } catch (error) {
      console.warn(
        '[AuthApiAdapter] Server logout call failed (ignored):',
        error
      );
    }
  }

  /** Never rejects. Resolves once this device forgot the session and the revoke
   *  is on its way; the lock stays held until the server answers, because that
   *  answer clears the cookie. */
  function logout(): Promise<void> {
    const isTakenByAnotherTab = watchOtherTabs();
    return new Promise((resolve) => {
      withSameSessionOwner(async () => {
        if (!isTakenByAnotherTab()) {
          await endSession(resolve);
        }
      })
        .catch((error: unknown) => {
          console.warn('[AuthApiAdapter] No session ended:', error);
        })
        .finally(resolve);
    });
  }

  async function replaceRefusedGuest(): Promise<string> {
    const isTakenByAnotherTab = watchOtherTabs();
    const response = await withSameSessionOwner((request) => {
      if (isTakenByAnotherTab()) {
        reloadApp();
        throw new Error('Another tab replaced the session of this one');
      }
      return createAnonymousSession(
        tokenStorage,
        authStore,
        request,
        refreshTokenVault
      );
    });
    return response.accessToken;
  }

  const adapter: AuthApiAdapter = {
    login(input: LoginInput): Promise<AuthResponse> {
      return openSession('/auth/login', input);
    },

    register(input: RegisterInput): Promise<AuthResponse> {
      return openSession('/auth/register', input);
    },

    logout,

    async refreshToken(): Promise<AuthTokens> {
      return refreshSessionTokens(
        httpClient,
        tokenStorage,
        refreshTokenVault,
        followTokenOwner(deps)
      );
    },

    async getProfile(): Promise<AuthUserProfile> {
      const { user } = await httpClient.get<{ user: AuthUserProfile }>(
        '/auth/me'
      );
      return user;
    },

    async forgotPassword(email: string): Promise<void> {
      await httpClient.post(
        '/auth/forgot-password',
        { email },
        { skipAuth: true }
      );
    },

    async resetPassword(token: string, newPassword: string): Promise<void> {
      await httpClient.post(
        '/auth/reset-password',
        { token, newPassword },
        { skipAuth: true }
      );
    },

    async verifyEmail(token: string): Promise<void> {
      await httpClient.post(
        '/auth/verify-email',
        { token },
        { skipAuth: true }
      );
    },

    async verifyEmailCode(code: string): Promise<void> {
      await httpClient.post('/auth/verify-email/code', { code });
    },

    async resendVerification(): Promise<void> {
      await httpClient.post('/auth/resend-verification', {});
    },
  };

  httpClient.setTokenProvider(tokenStorage);

  httpClient.setRefreshTokenCallback(async () => {
    const user = authStore.getState().user;

    if (!user) {
      return null;
    }

    if (user.isAnonymous) {
      try {
        const tokens = await adapter.refreshToken();
        return tokens.accessToken;
      } catch (refreshError) {
        if (classifyRefreshFailure(refreshError) === 'unavailable') {
          throw refreshError;
        }
        console.warn(
          '[AuthApiAdapter] Anonymous session rejected, creating a new one:',
          refreshError
        );
        return replaceRefusedGuest();
      }
    }

    try {
      const tokens = await adapter.refreshToken();
      return tokens.accessToken;
    } catch (error) {
      if (classifyRefreshFailure(error) === 'unavailable') {
        throw error;
      }
      console.warn(
        '[AuthApiAdapter] Refresh credential rejected, logging out:',
        error
      );
      authStore.getState().logout();
      void logout();
      try {
        onSessionLost();
      } catch (sessionLostError) {
        console.warn(
          '[AuthApiAdapter] onSessionLost callback failed:',
          sessionLostError
        );
      }
      return null;
    }
  });

  return adapter;
}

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
  requestSignOut,
  rotateSessionTokens,
  settleSignOut,
  withSameSessionOwner,
  withSessionLock,
  type SessionRequest,
} from '@knowtis/api-client';

import {
  clearAnonymousSession,
  getAnonymousUserId,
} from './anonymous-identity';
import { createAnonymousSession } from './anonymous-session';
import {
  followTokenOwner,
  watchOtherTabs,
  yieldToOtherTab,
  type SessionContext,
} from './session-owner';

interface CreateAuthApiAdapterDeps extends SessionContext {
  /** The API refused the session of a registered user. The callback must sign
   *  them out, because the adapter does not. */
  onSessionLost: () => void;
}

interface MigrationFields {
  anonymousUserId: string;
  anonymousToken: string;
}

const REVOKE_TIMEOUT_MS = 10_000;

export function createAuthApiAdapter(
  deps: CreateAuthApiAdapterDeps
): AuthApiAdapter {
  const {
    httpClient,
    tokenStorage,
    authStore,
    refreshTokenVault,
    onSessionLost,
  } = deps;
  let inflightLogout: Promise<void> | null = null;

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

  async function forgetStoredToken(): Promise<boolean> {
    try {
      await refreshTokenVault?.clear();
      return true;
    } catch (error) {
      console.warn('[AuthApiAdapter] Token left in the vault:', error);
      return false;
    }
  }

  /** Sent without `keepalive`: Chromium and WebKit do not abort such a request,
   *  and an answer that came after the abort or the page would clear the cookie
   *  of the next session. */
  async function revoke(refreshToken: string | null): Promise<boolean> {
    try {
      await httpClient.post(
        '/auth/logout',
        refreshToken ? { refreshToken } : {},
        {
          skipAuth: true,
          signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
        }
      );
      return true;
    } catch (error) {
      console.warn(
        '[AuthApiAdapter] Server logout call failed (ignored):',
        error
      );
      return false;
    }
  }

  /** The sign-out stays requested until this device cannot use the session: the
   *  phone deleted its token or can no longer read it, or the server cleared the
   *  cookie. */
  async function endSession(): Promise<void> {
    const refreshToken = await readTokenToRevoke();
    tokenStorage.clearTokens();
    const isForgotten = await forgetStoredToken();
    markSessionOwnerChange();
    const isRevoked = await revoke(refreshToken);
    if (refreshTokenVault ? isForgotten : isRevoked) {
      settleSignOut();
    }
  }

  /** Never rejects. Resolves once the server answered the revoke, or gave no
   *  answer in the 10 seconds after it was sent. Only then may the page unload,
   *  because that cuts the request and could leave the session open on the
   *  server. No revoke is sent when the session changed hands while the logout
   *  waited for its turn. */
  function logout(): Promise<void> {
    inflightLogout ??= leaveSession().finally(() => {
      inflightLogout = null;
    });
    return inflightLogout;
  }

  async function leaveSession(): Promise<void> {
    requestSignOut();
    const isTakenByAnotherTab = watchOtherTabs();
    try {
      await withSameSessionOwner(async () => {
        if (!isTakenByAnotherTab()) {
          await endSession();
        }
      });
    } catch (error) {
      console.warn('[AuthApiAdapter] No session ended:', error);
    }
  }

  async function replaceRefusedGuest(): Promise<string> {
    const isTakenByAnotherTab = watchOtherTabs();
    const response = await withSameSessionOwner((request) => {
      if (isTakenByAnotherTab()) {
        yieldToOtherTab(true);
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
      console.warn('[AuthApiAdapter] Refresh credential rejected:', error);
      onSessionLost();
      return null;
    }
  });

  return adapter;
}

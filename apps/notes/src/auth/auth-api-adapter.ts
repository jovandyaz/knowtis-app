import type {
  AuthResponse,
  AuthTokens,
  LoginInput,
  RegisterInput,
} from '@jovandyaz/auth';
import type {
  AuthApiAdapter,
  AuthStoreInstance,
  AuthUserProfile,
  TokenStorage,
} from '@jovandyaz/auth-react';

import {
  classifyRefreshFailure,
  markSessionOwnerChange,
  refreshSessionTokens,
  rotateSessionTokens,
  sessionRequestOptions,
  withSameSessionOwner,
  withSessionLock,
  writeRefreshToken,
  type IHttpClient,
  type RefreshTokenVault,
} from '@knowtis/api-client';

import {
  clearAnonymousSession,
  createAnonymousSession,
  getAnonymousUserId,
} from './anonymous-session';

interface CreateAuthApiAdapterDeps {
  httpClient: IHttpClient;
  tokenStorage: TokenStorage;
  authStore: AuthStoreInstance;
  refreshTokenVault?: RefreshTokenVault | undefined;
  onSessionLost?: () => void;
}

const DEFAULT_LOGIN_PATH = '/login';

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

  async function guestAccessToken(): Promise<string | null> {
    const accessToken = tokenStorage.getAccessToken();
    if (accessToken) {
      return accessToken;
    }
    try {
      const tokens = await rotateSessionTokens(
        httpClient,
        tokenStorage,
        refreshTokenVault
      );
      return tokens.accessToken;
    } catch (error) {
      if (classifyRefreshFailure(error) === 'unavailable') {
        throw error;
      }
      return null;
    }
  }

  /** The guest's notes move only with a token that proves whose they are. A
   *  session that opened without one would replace the guest's credential and
   *  lose them, so a refresh that cannot be judged fails the login. */
  async function anonymousMigrationFields(): Promise<{
    anonymousUserId: string;
    anonymousToken: string;
  } | null> {
    const { user } = authStore.getState();
    const anonymousUserId = getAnonymousUserId();
    if (!anonymousUserId || (user && !user.isAnonymous)) {
      return null;
    }
    const anonymousToken = await guestAccessToken();
    return anonymousToken ? { anonymousUserId, anonymousToken } : null;
  }

  async function startSession(response: AuthResponse): Promise<void> {
    if (refreshTokenVault) {
      await writeRefreshToken(refreshTokenVault, response.tokens.refreshToken);
    }
    markSessionOwnerChange();
    clearAnonymousSession();
    tokenStorage.setAccessToken(response.tokens.accessToken);
  }

  async function openSession(
    path: '/auth/login' | '/auth/register',
    input: LoginInput | RegisterInput
  ): Promise<AuthResponse> {
    const migrationFields = await anonymousMigrationFields();
    const response = await httpClient.post<AuthResponse>(
      path,
      { ...input, ...migrationFields },
      sessionRequestOptions()
    );
    await startSession(response);
    return response;
  }

  async function readTokenToRevoke(): Promise<string | null> {
    try {
      return (await refreshTokenVault?.read()) ?? null;
    } catch (error) {
      console.warn('[AuthApiAdapter] Token to revoke not readable:', error);
      return null;
    }
  }

  async function endSession(): Promise<void> {
    const refreshToken = await readTokenToRevoke();
    try {
      await httpClient.post(
        '/auth/logout',
        refreshToken ? { refreshToken } : {},
        sessionRequestOptions()
      );
    } catch (error) {
      console.warn(
        '[AuthApiAdapter] Server logout call failed (ignored):',
        error
      );
    }
    tokenStorage.clearTokens();
    try {
      await refreshTokenVault?.clear();
    } catch (error) {
      console.warn('[AuthApiAdapter] Token left in the vault:', error);
    }
    markSessionOwnerChange();
  }

  const adapter: AuthApiAdapter = {
    login(input: LoginInput): Promise<AuthResponse> {
      return withSessionLock(() => openSession('/auth/login', input));
    },

    register(input: RegisterInput): Promise<AuthResponse> {
      return withSessionLock(() => openSession('/auth/register', input));
    },

    logout(): Promise<void> {
      return withSessionLock(endSession);
    },

    async refreshToken(): Promise<AuthTokens> {
      return refreshSessionTokens(httpClient, tokenStorage, refreshTokenVault);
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
        const response = await withSameSessionOwner(() =>
          createAnonymousSession(tokenStorage, authStore, refreshTokenVault)
        );
        return response.accessToken;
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
      withSameSessionOwner(endSession).catch((endError: unknown) => {
        console.warn('[AuthApiAdapter] Refused session not ended:', endError);
      });
      authStore.getState().logout();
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

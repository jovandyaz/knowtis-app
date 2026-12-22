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
  ApiClientError,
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
  fetchSessionUser,
  getAnonymousUserId,
  persistAnonymousMarker,
} from './anonymous-session';

interface CreateAuthApiAdapterDeps {
  httpClient: IHttpClient;
  tokenStorage: TokenStorage;
  authStore: AuthStoreInstance;
  refreshTokenVault?: RefreshTokenVault | undefined;
  onSessionLost?: () => void;
}

interface MigrationFields {
  anonymousUserId: string;
  anonymousToken: string;
}

const DEFAULT_LOGIN_PATH = '/login';
const SERVICE_UNAVAILABLE = 503;

/** The account exists but the guest's notes stayed behind: signing in moves
 *  them, while signing up again is refused as a taken address. */
export class NotesNotMovedError extends Error {
  constructor(options?: ErrorOptions) {
    super('The account was created without the notes of the guest', options);
    this.name = 'NotesNotMovedError';
  }
}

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

  async function refreshStoredSession(): Promise<string | null> {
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

  async function unmarkedGuestFields(): Promise<MigrationFields | null> {
    const anonymousToken = await refreshStoredSession();
    if (!anonymousToken) {
      return null;
    }
    const owner = await fetchSessionUser(httpClient, anonymousToken);
    if (!owner.isAnonymous) {
      return null;
    }
    persistAnonymousMarker(owner.id);
    return { anonymousUserId: owner.id, anonymousToken };
  }

  /** The guest's notes move only with a token that proves whose they are. A
   *  session that opened without one would replace the guest's credential and
   *  lose them, so a refresh that cannot be judged fails the login. */
  async function anonymousMigrationFields(): Promise<MigrationFields | null> {
    const { user } = authStore.getState();
    if (user && !user.isAnonymous) {
      return null;
    }
    const anonymousUserId = getAnonymousUserId();
    if (!anonymousUserId) {
      return refreshTokenVault ? unmarkedGuestFields() : null;
    }
    const anonymousToken =
      tokenStorage.getAccessToken() ?? (await refreshStoredSession());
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
    body: Record<string, unknown>
  ): Promise<AuthResponse> {
    const response = await httpClient.post<AuthResponse>(
      path,
      body,
      sessionRequestOptions()
    );
    await startSession(response);
    return response;
  }

  async function login(input: LoginInput): Promise<AuthResponse> {
    const guest = await anonymousMigrationFields();
    return openSession('/auth/login', { ...input, ...guest });
  }

  async function register(input: RegisterInput): Promise<AuthResponse> {
    const guest = await anonymousMigrationFields();
    try {
      return await openSession('/auth/register', { ...input, ...guest });
    } catch (error) {
      if (
        guest &&
        ApiClientError.isApiClientError(error) &&
        error.status === SERVICE_UNAVAILABLE
      ) {
        throw new NotesNotMovedError({ cause: error });
      }
      throw error;
    }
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
      return withSessionLock(() => login(input));
    },

    register(input: RegisterInput): Promise<AuthResponse> {
      return withSessionLock(() => register(input));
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

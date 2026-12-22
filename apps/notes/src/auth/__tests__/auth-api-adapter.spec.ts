import { accessTokenFor } from '@/test/access-token';
import type { AuthResponse, AuthTokens } from '@jovandyaz/auth';
import type { AuthStoreInstance, TokenStorage } from '@jovandyaz/auth-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ApiClientError,
  type IHttpClient,
  type RefreshTokenVault,
} from '@knowtis/api-client';

import { createAnonymousSession } from '../anonymous-session';
import { createAuthApiAdapter } from '../auth-api-adapter';
import { ANON_STORAGE_KEY } from '../constants';

vi.mock('../anonymous-session', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, createAnonymousSession: vi.fn() };
});

function seedAnonymousSession(
  payload: unknown,
  { stringified = false }: { stringified?: boolean } = {}
): void {
  const value = stringified ? (payload as string) : JSON.stringify(payload);
  localStorage.setItem(ANON_STORAGE_KEY, value);
}

const ANON_AT = accessTokenFor('anon-1');

const VALID_ANON_MARKER = {
  userId: 'anon-1',
  expiresAt: Date.now() + 60_000,
};

function makeAnonymousContext(
  tokenStorage: TokenStorage,
  authStore: AuthStoreInstance
): void {
  seedAnonymousSession(VALID_ANON_MARKER);
  vi.mocked(tokenStorage.getAccessToken).mockReturnValue(ANON_AT);
  showUser(authStore, { id: 'anon-1', isAnonymous: true });
}

function showUser(
  authStore: AuthStoreInstance,
  user: { id: string; isAnonymous: boolean }
): void {
  authStore.getState().user = user as ReturnType<
    AuthStoreInstance['getState']
  >['user'];
}

function createMockHttpClient() {
  const mock = {
    request: vi.fn(),
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    setTokenProvider: vi.fn(),
    setRefreshTokenCallback: vi.fn(),
  };
  return mock as IHttpClient & typeof mock;
}

function createMockVault(stored: string | null = 'stored-rt') {
  return {
    read: vi.fn<RefreshTokenVault['read']>().mockResolvedValue(stored),
    write: vi.fn<RefreshTokenVault['write']>().mockResolvedValue(undefined),
    clear: vi.fn<RefreshTokenVault['clear']>().mockResolvedValue(undefined),
  };
}

function createMockTokenStorage(): TokenStorage {
  return {
    setAccessToken: vi.fn(),
    getAccessToken: vi.fn().mockReturnValue(null),
    getExpiresAt: vi.fn().mockReturnValue(null),
    clearTokens: vi.fn(),
    hasTokens: vi.fn().mockReturnValue(false),
    subscribe: vi.fn().mockReturnValue(() => {}),
  };
}

function createMockAuthStore(): AuthStoreInstance {
  const state = {
    user: null as { isAnonymous?: boolean } | null,
    isAuthenticated: false,
    isLoading: false,
    setUser: vi.fn(),
    handleAuthSuccess: vi.fn(),
    logout: vi.fn(),
    setLoading: vi.fn(),
  };
  const store = (() => state) as unknown as AuthStoreInstance;
  store.getState = () => state as ReturnType<AuthStoreInstance['getState']>;
  store.setState = vi.fn() as AuthStoreInstance['setState'];
  store.subscribe = vi
    .fn()
    .mockReturnValue(() => {}) as AuthStoreInstance['subscribe'];
  return store;
}

const AUTH_RESPONSE: AuthResponse = {
  user: { id: '1', email: 'a@b.com', name: 'Test', avatarUrl: null },
  tokens: { accessToken: 'at', refreshToken: 'rt' },
};

const AUTH_TOKENS: AuthTokens = {
  accessToken: accessTokenFor('1'),
  refreshToken: 'new-rt',
};

async function rejectRefresh(url: string): Promise<AuthResponse> {
  if (url === '/auth/refresh') {
    throw new ApiClientError('Refresh token is required', 400);
  }
  return AUTH_RESPONSE;
}

const TIMED_REQUEST = { skipAuth: true, signal: expect.any(AbortSignal) };
const REVOKE_REQUEST = { ...TIMED_REQUEST, keepalive: true };

describe('createAuthApiAdapter', () => {
  let httpClient: ReturnType<typeof createMockHttpClient>;
  let tokenStorage: ReturnType<typeof createMockTokenStorage>;
  let authStore: ReturnType<typeof createMockAuthStore>;

  beforeEach(() => {
    httpClient = createMockHttpClient();
    tokenStorage = createMockTokenStorage();
    authStore = createMockAuthStore();
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('registers a refresh token callback on creation', () => {
    createAuthApiAdapter({ httpClient, tokenStorage, authStore });
    expect(httpClient.setRefreshTokenCallback).toHaveBeenCalledOnce();
    expect(httpClient.setRefreshTokenCallback).toHaveBeenCalledWith(
      expect.any(Function)
    );
  });

  describe('login', () => {
    it('calls POST /auth/login with skipAuth and stores access token only', async () => {
      httpClient.post.mockResolvedValue(AUTH_RESPONSE);
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });

      const result = await adapter.login({
        email: 'a@b.com',
        password: 'pass',
      });

      expect(httpClient.post).toHaveBeenCalledWith(
        '/auth/login',
        { email: 'a@b.com', password: 'pass' },
        TIMED_REQUEST
      );
      expect(tokenStorage.setAccessToken).toHaveBeenCalledWith('at');
      expect(result).toBe(AUTH_RESPONSE);
    });

    it('forwards anonymousUserId + the in-memory anonymousToken when an anonymous session exists, then clears it', async () => {
      makeAnonymousContext(tokenStorage, authStore);
      httpClient.post.mockResolvedValue(AUTH_RESPONSE);
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });

      await adapter.login({ email: 'a@b.com', password: 'pass' });

      expect(httpClient.post).toHaveBeenCalledWith(
        '/auth/login',
        expect.objectContaining({
          email: 'a@b.com',
          password: 'pass',
          anonymousUserId: 'anon-1',
          anonymousToken: ANON_AT,
        }),
        TIMED_REQUEST
      );
      expect(localStorage.getItem(ANON_STORAGE_KEY)).toBeNull();
    });

    it('does not forward anonymous fields when stored session JSON is malformed', async () => {
      seedAnonymousSession('{not-json', { stringified: true });
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      httpClient.post.mockResolvedValue(AUTH_RESPONSE);
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });

      await adapter.login({ email: 'a@b.com', password: 'pass' });

      expect(httpClient.post).toHaveBeenCalledWith(
        '/auth/login',
        { email: 'a@b.com', password: 'pass' },
        TIMED_REQUEST
      );
    });

    it('does not forward anonymous fields when the guest has no token and its refresh is rejected', async () => {
      seedAnonymousSession(VALID_ANON_MARKER);
      httpClient.post.mockImplementation(rejectRefresh);
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });

      await adapter.login({ email: 'a@b.com', password: 'pass' });

      expect(httpClient.post).toHaveBeenCalledWith(
        '/auth/login',
        { email: 'a@b.com', password: 'pass' },
        TIMED_REQUEST
      );
    });

    it('does not forward anonymous fields when the stored marker is expired', async () => {
      makeAnonymousContext(tokenStorage, authStore);
      seedAnonymousSession({
        userId: 'anon-1',
        expiresAt: Date.now() - 1_000,
      });
      httpClient.post.mockResolvedValue(AUTH_RESPONSE);
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });

      await adapter.login({ email: 'a@b.com', password: 'pass' });

      expect(httpClient.post).toHaveBeenCalledWith(
        '/auth/login',
        { email: 'a@b.com', password: 'pass' },
        TIMED_REQUEST
      );
    });
  });

  describe('register', () => {
    it('calls POST /auth/register with skipAuth and stores access token only', async () => {
      httpClient.post.mockResolvedValue(AUTH_RESPONSE);
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });

      const result = await adapter.register({
        email: 'a@b.com',
        name: 'Test',
        password: 'pass',
      });

      expect(httpClient.post).toHaveBeenCalledWith(
        '/auth/register',
        { email: 'a@b.com', name: 'Test', password: 'pass' },
        TIMED_REQUEST
      );
      expect(tokenStorage.setAccessToken).toHaveBeenCalledWith('at');
      expect(result).toBe(AUTH_RESPONSE);
    });

    it('forwards anonymousUserId + the in-memory anonymousToken when an anonymous session exists, then clears it', async () => {
      makeAnonymousContext(tokenStorage, authStore);
      httpClient.post.mockResolvedValue(AUTH_RESPONSE);
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });

      await adapter.register({
        email: 'a@b.com',
        name: 'Test',
        password: 'pass',
      });

      expect(httpClient.post).toHaveBeenCalledWith(
        '/auth/register',
        expect.objectContaining({
          email: 'a@b.com',
          name: 'Test',
          password: 'pass',
          anonymousUserId: 'anon-1',
          anonymousToken: ANON_AT,
        }),
        TIMED_REQUEST
      );
      expect(localStorage.getItem(ANON_STORAGE_KEY)).toBeNull();
    });

    it('does not forward anonymous fields when the marker is malformed, expired, or its guest cannot be refreshed', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      httpClient.post.mockImplementation(rejectRefresh);
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });
      const baseInput = { email: 'a@b.com', name: 'Test', password: 'pass' };
      const baseExpected = TIMED_REQUEST;

      seedAnonymousSession('{not-json', { stringified: true });
      await adapter.register(baseInput);
      expect(httpClient.post).toHaveBeenLastCalledWith(
        '/auth/register',
        baseInput,
        baseExpected
      );

      seedAnonymousSession(VALID_ANON_MARKER);
      await adapter.register(baseInput);
      expect(httpClient.post).toHaveBeenLastCalledWith(
        '/auth/register',
        baseInput,
        baseExpected
      );

      makeAnonymousContext(tokenStorage, authStore);
      seedAnonymousSession({
        userId: 'anon-1',
        expiresAt: Date.now() - 1_000,
      });
      await adapter.register(baseInput);
      expect(httpClient.post).toHaveBeenLastCalledWith(
        '/auth/register',
        baseInput,
        baseExpected
      );
    });
  });

  describe('logout', () => {
    it('sends empty body to /auth/logout then clears tokens', async () => {
      httpClient.post.mockResolvedValue(undefined);
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });

      await adapter.logout();

      expect(httpClient.post).toHaveBeenCalledWith(
        '/auth/logout',
        {},
        REVOKE_REQUEST
      );
      expect(tokenStorage.clearTokens).toHaveBeenCalledOnce();
    });

    it('clears tokens even if the server call fails', async () => {
      httpClient.post.mockRejectedValue(new Error('network'));
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });

      await adapter.logout();

      expect(tokenStorage.clearTokens).toHaveBeenCalledOnce();
    });
  });

  describe('refreshToken', () => {
    beforeEach(() => {
      showUser(authStore, { id: '1', isAnonymous: false });
    });

    it('calls POST /auth/refresh with empty body and stores access token only', async () => {
      httpClient.post.mockResolvedValue(AUTH_TOKENS);
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });

      const result = await adapter.refreshToken();

      expect(httpClient.post).toHaveBeenCalledWith(
        '/auth/refresh',
        {},
        TIMED_REQUEST
      );
      expect(tokenStorage.setAccessToken).toHaveBeenCalledWith(
        AUTH_TOKENS.accessToken
      );
      expect(result).toBe(AUTH_TOKENS);
    });
  });

  describe('getProfile', () => {
    it('calls GET /auth/me (authenticated)', async () => {
      const profile = {
        id: '1',
        email: 'a@b.com',
        name: 'Test',
        avatarUrl: null,
      };
      httpClient.get.mockResolvedValue({ user: profile });
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });

      const result = await adapter.getProfile();

      expect(httpClient.get).toHaveBeenCalledWith('/auth/me');
      expect(result).toBe(profile);
    });
  });

  describe('forgotPassword', () => {
    it('calls POST /auth/forgot-password with skipAuth', async () => {
      httpClient.post.mockResolvedValue(undefined);
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });

      await adapter.forgotPassword('a@b.com');

      expect(httpClient.post).toHaveBeenCalledWith(
        '/auth/forgot-password',
        { email: 'a@b.com' },
        { skipAuth: true }
      );
    });
  });

  describe('resetPassword', () => {
    it('calls POST /auth/reset-password with skipAuth', async () => {
      httpClient.post.mockResolvedValue(undefined);
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });

      await adapter.resetPassword('tok', 'newpass');

      expect(httpClient.post).toHaveBeenCalledWith(
        '/auth/reset-password',
        { token: 'tok', newPassword: 'newpass' },
        { skipAuth: true }
      );
    });
  });

  describe('verifyEmail', () => {
    it('calls POST /auth/verify-email with skipAuth', async () => {
      httpClient.post.mockResolvedValue(undefined);
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });

      await adapter.verifyEmail('tok');

      expect(httpClient.post).toHaveBeenCalledWith(
        '/auth/verify-email',
        { token: 'tok' },
        { skipAuth: true }
      );
    });
  });

  describe('verifyEmailCode', () => {
    it('calls POST /auth/verify-email/code (authenticated)', async () => {
      httpClient.post.mockResolvedValue(undefined);
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });

      await adapter.verifyEmailCode('123456');

      expect(httpClient.post).toHaveBeenCalledWith('/auth/verify-email/code', {
        code: '123456',
      });
    });
  });

  describe('resendVerification', () => {
    it('calls POST /auth/resend-verification (authenticated)', async () => {
      httpClient.post.mockResolvedValue(undefined);
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });

      await adapter.resendVerification();

      expect(httpClient.post).toHaveBeenCalledWith(
        '/auth/resend-verification',
        {}
      );
    });
  });

  describe('refresh token callback', () => {
    it('returns new access token on successful refresh', async () => {
      httpClient.post.mockResolvedValue(AUTH_TOKENS);
      showUser(authStore, { id: '1', isAnonymous: false });
      createAuthApiAdapter({ httpClient, tokenStorage, authStore });

      const callback = httpClient.setRefreshTokenCallback.mock.calls[0][0];
      const result = await callback();

      expect(result).toBe(AUTH_TOKENS.accessToken);
    });

    it('refreshes an anonymous session via the refresh cookie', async () => {
      httpClient.post.mockResolvedValue(AUTH_TOKENS);
      showUser(authStore, { id: '1', isAnonymous: true });
      createAuthApiAdapter({ httpClient, tokenStorage, authStore });

      const callback = httpClient.setRefreshTokenCallback.mock.calls[0][0];
      const result = await callback();

      expect(result).toBe(AUTH_TOKENS.accessToken);
      expect(httpClient.post).toHaveBeenCalledWith(
        '/auth/refresh',
        {},
        TIMED_REQUEST
      );
    });

    it('creates a new anonymous session when the anonymous refresh is rejected', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      httpClient.post.mockRejectedValue(
        new ApiClientError('Unauthorized', 401)
      );
      vi.mocked(createAnonymousSession).mockResolvedValue({
        user: { id: 'anon-2', name: 'Anonymous', isAnonymous: true },
        accessToken: 'replacement-at',
      });
      showUser(authStore, { id: '1', isAnonymous: true });
      createAuthApiAdapter({ httpClient, tokenStorage, authStore });

      const callback = httpClient.setRefreshTokenCallback.mock.calls[0][0];
      const result = await callback();

      expect(result).toBe('replacement-at');
      expect(createAnonymousSession).toHaveBeenCalledWith(
        tokenStorage,
        authStore,
        TIMED_REQUEST,
        undefined
      );
      expect(authStore.getState().logout).not.toHaveBeenCalled();
    });

    it('clears store, redirects to login and returns null when the credential is rejected for a non-anonymous user', async () => {
      const onSessionLost = vi.fn();
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      httpClient.post.mockRejectedValue(
        new ApiClientError('Invalid refresh token', 401)
      );
      showUser(authStore, { id: '1', isAnonymous: false });
      createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
        onSessionLost,
      });

      const callback = httpClient.setRefreshTokenCallback.mock.calls[0][0];
      const result = await callback();

      expect(result).toBeNull();
      await vi.waitFor(() => {
        expect(tokenStorage.clearTokens).toHaveBeenCalled();
      });
      expect(authStore.getState().logout).toHaveBeenCalledTimes(1);
      expect(onSessionLost).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a server error', new ApiClientError('Boom', 503)],
      ['a network failure', new ApiClientError('Network error', 0)],
    ])(
      'propagates %s for a non-anonymous user without touching the session',
      async (_label, failure) => {
        vi.mocked(createAnonymousSession).mockClear();
        const onSessionLost = vi.fn();
        httpClient.post.mockRejectedValue(failure);
        showUser(authStore, { id: '1', isAnonymous: false });
        createAuthApiAdapter({
          httpClient,
          tokenStorage,
          authStore,
          onSessionLost,
        });

        const callback = httpClient.setRefreshTokenCallback.mock.calls[0][0];

        await expect(callback()).rejects.toBe(failure);
        expect(authStore.getState().logout).not.toHaveBeenCalled();
        expect(onSessionLost).not.toHaveBeenCalled();
        expect(createAnonymousSession).not.toHaveBeenCalled();
      }
    );

    it('propagates a transient failure for an anonymous user instead of minting a new identity', async () => {
      vi.mocked(createAnonymousSession).mockClear();
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const failure = new ApiClientError('Service Unavailable', 503);
      httpClient.post.mockRejectedValue(failure);
      showUser(authStore, { id: '1', isAnonymous: true });
      createAuthApiAdapter({ httpClient, tokenStorage, authStore });

      const callback = httpClient.setRefreshTokenCallback.mock.calls[0][0];

      await expect(callback()).rejects.toBe(failure);
      expect(createAnonymousSession).not.toHaveBeenCalled();
    });
  });

  describe('with a refresh-token vault', () => {
    let refreshTokenVault: ReturnType<typeof createMockVault>;

    beforeEach(() => {
      refreshTokenVault = createMockVault();
    });

    function createNativeAdapter(onSessionLost = vi.fn()) {
      return createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
        refreshTokenVault,
        onSessionLost,
      });
    }

    it.each(['login', 'register'] as const)(
      '%s writes the refresh token from the body to the vault',
      async (action) => {
        refreshTokenVault.read.mockResolvedValue(null);
        httpClient.post.mockResolvedValue(AUTH_RESPONSE);
        const adapter = createNativeAdapter();

        await adapter[action]({
          email: 'a@b.com',
          name: 'Test',
          password: 'pass',
        });

        expect(refreshTokenVault.write).toHaveBeenCalledWith('rt');
        expect(tokenStorage.setAccessToken).toHaveBeenCalledWith('at');
      }
    );

    it.each(['login', 'register'] as const)(
      '%s refuses a response that carries no refresh token',
      async (action) => {
        refreshTokenVault.read.mockResolvedValue(null);
        httpClient.post.mockResolvedValue({
          user: AUTH_RESPONSE.user,
          tokens: { accessToken: 'at' },
        });
        const adapter = createNativeAdapter();

        await expect(
          adapter[action]({
            email: 'a@b.com',
            name: 'Test',
            password: 'pass',
          })
        ).rejects.toThrow(
          'The native session response carried no refresh token'
        );

        expect(refreshTokenVault.write).not.toHaveBeenCalled();
        expect(tokenStorage.setAccessToken).not.toHaveBeenCalled();
      }
    );

    it('logout posts the refresh token from the vault, then clears both tokens', async () => {
      httpClient.post.mockResolvedValue(undefined);
      const adapter = createNativeAdapter();

      await adapter.logout();

      expect(httpClient.post).toHaveBeenCalledWith(
        '/auth/logout',
        { refreshToken: 'stored-rt' },
        REVOKE_REQUEST
      );
      expect(refreshTokenVault.clear).toHaveBeenCalledOnce();
      expect(tokenStorage.clearTokens).toHaveBeenCalledOnce();
    });

    it('clears the vault when the logout call fails', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      httpClient.post.mockRejectedValue(new ApiClientError('Network', 0));
      const adapter = createNativeAdapter();

      await adapter.logout();

      expect(refreshTokenVault.clear).toHaveBeenCalledOnce();
      expect(tokenStorage.clearTokens).toHaveBeenCalledOnce();
    });

    it('signs out when the Keychain cannot be read', async () => {
      const failure = new Error('Keychain error -25308');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      refreshTokenVault.read.mockRejectedValue(failure);
      httpClient.post.mockResolvedValue(undefined);
      const adapter = createNativeAdapter();

      await expect(adapter.logout()).resolves.toBeUndefined();

      expect(warn).toHaveBeenCalledWith(expect.any(String), failure);
      expect(refreshTokenVault.clear).toHaveBeenCalledOnce();
      expect(tokenStorage.clearTokens).toHaveBeenCalledOnce();
    });

    it('signs out when the Keychain cannot delete the token', async () => {
      const failure = new Error('Keychain error -25308');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      refreshTokenVault.clear.mockRejectedValue(failure);
      httpClient.post.mockResolvedValue(undefined);
      const adapter = createNativeAdapter();

      await expect(adapter.logout()).resolves.toBeUndefined();

      expect(warn).toHaveBeenCalledWith(expect.any(String), failure);
      expect(tokenStorage.clearTokens).toHaveBeenCalledOnce();
    });

    it('logs each of the three failures of one logout', async () => {
      const failures = [
        new Error('Keychain read'),
        new Error('Keychain delete'),
        new ApiClientError('Network', 0),
      ] as const;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      refreshTokenVault.read.mockRejectedValue(failures[0]);
      refreshTokenVault.clear.mockRejectedValue(failures[1]);
      httpClient.post.mockRejectedValue(failures[2]);
      const adapter = createNativeAdapter();

      await expect(adapter.logout()).resolves.toBeUndefined();

      expect(warn.mock.calls.map(([, failure]) => failure)).toEqual(failures);
    });

    it('logout posts an empty body when the vault holds no token', async () => {
      refreshTokenVault.read.mockResolvedValue(null);
      httpClient.post.mockResolvedValue(undefined);
      const adapter = createNativeAdapter();

      await adapter.logout();

      expect(httpClient.post).toHaveBeenCalledWith(
        '/auth/logout',
        {},
        REVOKE_REQUEST
      );
      expect(refreshTokenVault.clear).toHaveBeenCalledOnce();
    });

    it('refreshToken sends the stored token and keeps the rotated one', async () => {
      showUser(authStore, { id: '1', isAnonymous: false });
      httpClient.post.mockResolvedValue(AUTH_TOKENS);
      const adapter = createNativeAdapter();

      await adapter.refreshToken();

      expect(httpClient.post).toHaveBeenCalledWith(
        '/auth/refresh',
        { refreshToken: 'stored-rt' },
        TIMED_REQUEST
      );
      expect(refreshTokenVault.write).toHaveBeenCalledWith('new-rt');
    });

    it('signs a registered user out of both tokens when the refresh is rejected', async () => {
      const onSessionLost = vi.fn();
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      httpClient.post.mockImplementation(async (url: string) => {
        if (url === '/auth/refresh') {
          throw new ApiClientError('Reused', 401, 'TOKEN_REUSE_DETECTED');
        }
        return undefined;
      });
      showUser(authStore, { id: '1', isAnonymous: false });
      createNativeAdapter(onSessionLost);

      const callback = httpClient.setRefreshTokenCallback.mock.calls[0][0];

      await expect(callback()).resolves.toBeNull();
      await vi.waitFor(() => {
        expect(tokenStorage.clearTokens).toHaveBeenCalled();
      });
      expect(refreshTokenVault.clear).toHaveBeenCalled();
      expect(onSessionLost).toHaveBeenCalledOnce();
    });

    it('keeps the vault when the refresh cannot reach the server', async () => {
      const failure = new ApiClientError('Network error', 0);
      httpClient.post.mockRejectedValue(failure);
      showUser(authStore, { id: '1', isAnonymous: false });
      createNativeAdapter();

      const callback = httpClient.setRefreshTokenCallback.mock.calls[0][0];

      await expect(callback()).rejects.toBe(failure);
      expect(refreshTokenVault.clear).not.toHaveBeenCalled();
      expect(tokenStorage.clearTokens).not.toHaveBeenCalled();
    });

    it('hands the vault to the replacement anonymous session', async () => {
      vi.mocked(createAnonymousSession).mockClear();
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      httpClient.post.mockRejectedValue(
        new ApiClientError('Expired', 401, 'SESSION_EXPIRED')
      );
      vi.mocked(createAnonymousSession).mockResolvedValue({
        user: { id: 'anon-2', name: 'Anonymous', isAnonymous: true },
        accessToken: 'replacement-at',
        refreshToken: 'replacement-rt',
      });
      showUser(authStore, { id: '1', isAnonymous: true });
      createNativeAdapter();

      const callback = httpClient.setRefreshTokenCallback.mock.calls[0][0];

      await expect(callback()).resolves.toBe('replacement-at');
      expect(createAnonymousSession).toHaveBeenCalledWith(
        tokenStorage,
        authStore,
        TIMED_REQUEST,
        refreshTokenVault
      );
    });
  });

  describe('refreshToken idempotency', () => {
    beforeEach(() => {
      showUser(authStore, { id: '1', isAnonymous: false });
    });

    it('coalesces concurrent refresh calls into a single POST /auth/refresh', async () => {
      let resolvePost: (value: AuthTokens) => void = () => {};
      httpClient.post.mockImplementation(
        () =>
          new Promise<AuthTokens>((resolve) => {
            resolvePost = resolve;
          })
      );
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });

      const callA = adapter.refreshToken();
      const callB = adapter.refreshToken();
      const callC = adapter.refreshToken();
      await vi.waitFor(() => {
        expect(httpClient.post).toHaveBeenCalledTimes(1);
      });

      resolvePost(AUTH_TOKENS);
      const [resA, resB, resC] = await Promise.all([callA, callB, callC]);

      expect(httpClient.post).toHaveBeenCalledTimes(1);
      expect(resA).toBe(AUTH_TOKENS);
      expect(resB).toBe(AUTH_TOKENS);
      expect(resC).toBe(AUTH_TOKENS);
      expect(tokenStorage.setAccessToken).toHaveBeenCalledTimes(1);
    });

    it('allows a new refresh after the previous one settles', async () => {
      httpClient.post.mockResolvedValueOnce(AUTH_TOKENS);
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });

      await adapter.refreshToken();

      httpClient.post.mockResolvedValueOnce({
        accessToken: accessTokenFor('1', 'second'),
        refreshToken: 'second-rt',
      });
      const second = await adapter.refreshToken();

      expect(httpClient.post).toHaveBeenCalledTimes(2);
      expect(second.accessToken).toBe(accessTokenFor('1', 'second'));
    });

    it('clears the in-flight promise on failure so retries are possible', async () => {
      httpClient.post.mockRejectedValueOnce(new Error('boom'));
      const adapter = createAuthApiAdapter({
        httpClient,
        tokenStorage,
        authStore,
      });

      await expect(adapter.refreshToken()).rejects.toThrow('boom');

      httpClient.post.mockResolvedValueOnce(AUTH_TOKENS);
      const retry = await adapter.refreshToken();

      expect(retry).toBe(AUTH_TOKENS);
      expect(httpClient.post).toHaveBeenCalledTimes(2);
    });
  });
});

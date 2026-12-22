import { accessTokenFor } from '@/test/access-token';
import { refuseStorage } from '@/test/refuse-storage';
import type { AuthStoreInstance, TokenStorage } from '@jovandyaz/auth-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ApiClientError,
  httpClient,
  type RefreshTokenVault,
} from '@knowtis/api-client';

import { initAnonymousSession } from '../anonymous-session';
import { ANON_STORAGE_KEY, AUTH_STORAGE_KEY } from '../constants';
import { SessionExpiredError } from '../init-auth';

vi.mock('@knowtis/api-client', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, httpClient: { post: vi.fn() } };
});

const REFRESHED_AT = accessTokenFor('existing-anon');
const TIMED_REQUEST = { skipAuth: true, signal: expect.any(AbortSignal) };

function stubNavigatorLocks(
  request: (name: string, callback: () => Promise<unknown>) => Promise<unknown>
): () => void {
  Object.defineProperty(navigator, 'locks', {
    value: { request },
    configurable: true,
  });
  return () => {
    delete (navigator as { locks?: unknown }).locks;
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

interface MockState {
  isAuthenticated: boolean;
  user: { isAnonymous?: boolean } | null;
  setUser: ReturnType<typeof vi.fn>;
  setLoading: ReturnType<typeof vi.fn>;
}

function createMockAuthStore(initial: Partial<MockState> = {}): {
  store: AuthStoreInstance;
  state: MockState;
} {
  const state: MockState = {
    isAuthenticated: initial.isAuthenticated ?? false,
    user: initial.user ?? null,
    setUser: initial.setUser ?? vi.fn(),
    setLoading: initial.setLoading ?? vi.fn(),
  };
  const store = {
    getState: () => state,
    setState: vi.fn(),
    subscribe: vi.fn().mockReturnValue(() => {}),
  } as unknown as AuthStoreInstance;
  return { store, state };
}

describe('initAnonymousSession — demotion guard', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('throws SessionExpiredError when the persisted auth store recorded a registered user but the in-memory store has been cleared', async () => {
    localStorage.setItem(
      AUTH_STORAGE_KEY,
      JSON.stringify({
        state: {
          user: { id: 'real-user', isAnonymous: false },
          isAuthenticated: false,
        },
        version: 0,
      })
    );

    const { store } = createMockAuthStore({
      isAuthenticated: false,
      user: null,
    });
    const tokenStorage = createMockTokenStorage();

    await expect(
      initAnonymousSession(tokenStorage, store)
    ).rejects.toBeInstanceOf(SessionExpiredError);

    expect(vi.mocked(httpClient.post)).not.toHaveBeenCalled();
  });

  it('returns early without creating a new session when the store re-reads as authenticated (race with concurrent refresh)', async () => {
    const { store } = createMockAuthStore({
      isAuthenticated: false,
      user: null,
    });

    let readCount = 0;
    const originalGetState = store.getState;
    store.getState = () => {
      readCount += 1;
      if (readCount >= 2) {
        return {
          ...originalGetState(),
          isAuthenticated: true,
          user: { isAnonymous: false },
        } as ReturnType<AuthStoreInstance['getState']>;
      }
      return originalGetState();
    };

    const tokenStorage = createMockTokenStorage();
    await initAnonymousSession(tokenStorage, store);

    expect(vi.mocked(httpClient.post)).not.toHaveBeenCalled();
  });

  it('creates a new anonymous session when no previous registered user is recorded and no stored anonymous session exists', async () => {
    vi.mocked(httpClient.post).mockResolvedValue({
      user: { id: 'new-anon', name: 'Anonymous', isAnonymous: true },
      accessToken: 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjk5OTk5OTk5OTl9.signature',
    });

    const { store, state } = createMockAuthStore({
      isAuthenticated: false,
      user: null,
    });
    const tokenStorage = createMockTokenStorage();

    await initAnonymousSession(tokenStorage, store);

    expect(vi.mocked(httpClient.post)).toHaveBeenCalledWith(
      '/auth/anonymous',
      {},
      TIMED_REQUEST
    );
    expect(state.setUser).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'new-anon', isAnonymous: true })
    );
    expect(localStorage.getItem(ANON_STORAGE_KEY)).not.toBeNull();
  });

  it('starts a fresh anonymous session when the browser refuses storage', async () => {
    refuseStorage();
    vi.mocked(httpClient.post).mockResolvedValue({
      user: { id: 'new-anon', name: 'Anonymous', isAnonymous: true },
      accessToken: 'new-at',
    });
    const { store, state } = createMockAuthStore({
      isAuthenticated: false,
      user: null,
    });

    await initAnonymousSession(createMockTokenStorage(), store);

    expect(state.setUser).toHaveBeenCalledWith({
      id: 'new-anon',
      email: '',
      name: 'Anonymous',
      avatarUrl: null,
      isAnonymous: true,
    });
    expect(state.setLoading).not.toHaveBeenCalled();
  });

  it('never persists the access token to localStorage', async () => {
    vi.mocked(httpClient.post).mockResolvedValue({
      user: { id: 'new-anon', name: 'Anonymous', isAnonymous: true },
      accessToken: 'super-secret-jwt',
    });

    const { store } = createMockAuthStore({
      isAuthenticated: false,
      user: null,
    });
    const tokenStorage = createMockTokenStorage();

    await initAnonymousSession(tokenStorage, store);

    const stored = localStorage.getItem(ANON_STORAGE_KEY);
    expect(stored).not.toBeNull();
    expect(stored).not.toContain('super-secret-jwt');
    expect(JSON.parse(stored as string)).toEqual({
      userId: 'new-anon',
      expiresAt: expect.any(Number),
    });
    expect(tokenStorage.setAccessToken).toHaveBeenCalledWith(
      'super-secret-jwt'
    );
  });

  it('restores a stored anonymous session via the refresh cookie', async () => {
    localStorage.setItem(
      ANON_STORAGE_KEY,
      JSON.stringify({
        userId: 'existing-anon',
        expiresAt: Date.now() + 60_000,
      })
    );
    vi.mocked(httpClient.post).mockResolvedValue({
      accessToken: REFRESHED_AT,
    });

    const { store, state } = createMockAuthStore({
      isAuthenticated: false,
      user: null,
    });
    const tokenStorage = createMockTokenStorage();

    await initAnonymousSession(tokenStorage, store);

    expect(vi.mocked(httpClient.post)).toHaveBeenCalledWith(
      '/auth/refresh',
      {},
      TIMED_REQUEST
    );
    expect(tokenStorage.setAccessToken).toHaveBeenCalledWith(REFRESHED_AT);
    expect(state.setUser).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'existing-anon', isAnonymous: true })
    );
    expect(localStorage.getItem(ANON_STORAGE_KEY)).not.toContain('accessToken');
  });

  it('migrates a legacy stored token by exchanging it for a cookie session and strips it from storage', async () => {
    localStorage.setItem(
      ANON_STORAGE_KEY,
      JSON.stringify({
        userId: 'legacy-anon',
        accessToken: 'legacy-jwt',
        expiresAt: Date.now() + 60_000,
      })
    );
    vi.mocked(httpClient.post).mockResolvedValue({
      user: { id: 'legacy-anon', name: 'Anonymous', isAnonymous: true },
      accessToken: 'fresh-at',
    });

    const { store } = createMockAuthStore({
      isAuthenticated: false,
      user: null,
    });
    const tokenStorage = createMockTokenStorage();

    await initAnonymousSession(tokenStorage, store);

    expect(vi.mocked(httpClient.post)).toHaveBeenCalledWith(
      '/auth/anonymous',
      { anonymousToken: 'legacy-jwt' },
      TIMED_REQUEST
    );
    expect(tokenStorage.setAccessToken).toHaveBeenCalledWith('fresh-at');
    const stored = localStorage.getItem(ANON_STORAGE_KEY);
    expect(stored).not.toContain('legacy-jwt');
    expect(JSON.parse(stored as string)).toEqual({
      userId: 'legacy-anon',
      expiresAt: expect.any(Number),
    });
  });

  it('creates a new anonymous session when the refresh restore is rejected as unauthorized', async () => {
    localStorage.setItem(
      ANON_STORAGE_KEY,
      JSON.stringify({
        userId: 'existing-anon',
        expiresAt: Date.now() + 60_000,
      })
    );
    vi.mocked(httpClient.post).mockImplementation(async (url: string) => {
      if (url === '/auth/refresh') {
        throw new ApiClientError('Unauthorized', 401, 'UNAUTHORIZED');
      }
      return {
        user: { id: 'replacement-anon', name: 'Anonymous', isAnonymous: true },
        accessToken: 'new-at',
      };
    });

    const { store, state } = createMockAuthStore({
      isAuthenticated: false,
      user: null,
    });
    const tokenStorage = createMockTokenStorage();

    await initAnonymousSession(tokenStorage, store);

    expect(vi.mocked(httpClient.post)).toHaveBeenCalledWith(
      '/auth/anonymous',
      {},
      TIMED_REQUEST
    );
    expect(state.setUser).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'replacement-anon', isAnonymous: true })
    );
  });

  it('creates a new anonymous session when the server reports no refresh credential at all', async () => {
    localStorage.setItem(
      ANON_STORAGE_KEY,
      JSON.stringify({
        userId: 'existing-anon',
        expiresAt: Date.now() + 60_000,
      })
    );
    vi.mocked(httpClient.post).mockImplementation(async (url: string) => {
      if (url === '/auth/refresh') {
        throw new ApiClientError('Refresh token is required', 400);
      }
      return {
        user: { id: 'replacement-anon', name: 'Anonymous', isAnonymous: true },
        accessToken: 'new-at',
      };
    });

    const { store, state } = createMockAuthStore({
      isAuthenticated: false,
      user: null,
    });
    const tokenStorage = createMockTokenStorage();

    await initAnonymousSession(tokenStorage, store);

    expect(vi.mocked(httpClient.post)).toHaveBeenCalledWith(
      '/auth/anonymous',
      {},
      TIMED_REQUEST
    );
    expect(state.setUser).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'replacement-anon', isAnonymous: true })
    );
    expect(localStorage.getItem(ANON_STORAGE_KEY)).toContain(
      'replacement-anon'
    );
  });

  it.each([
    ['throttled', 429],
    ['unavailable', 503],
  ])('keeps the marker when the refresh is %s', async (_label, status) => {
    localStorage.setItem(
      ANON_STORAGE_KEY,
      JSON.stringify({
        userId: 'existing-anon',
        expiresAt: Date.now() + 60_000,
      })
    );
    vi.mocked(httpClient.post).mockImplementation(async (url: string) => {
      if (url === '/auth/refresh') {
        throw new ApiClientError('Boom', status);
      }
      return { user: null, accessToken: 'unexpected' };
    });

    const { store, state } = createMockAuthStore({
      isAuthenticated: false,
      user: null,
    });

    await initAnonymousSession(createMockTokenStorage(), store);

    expect(vi.mocked(httpClient.post)).not.toHaveBeenCalledWith(
      '/auth/anonymous',
      expect.anything(),
      expect.anything()
    );
    expect(localStorage.getItem(ANON_STORAGE_KEY)).toContain('existing-anon');
    expect(state.setUser).not.toHaveBeenCalled();
    expect(state.setLoading).toHaveBeenCalledWith(false);
  });

  it('coalesces two concurrent restores into a single refresh request', async () => {
    localStorage.setItem(
      ANON_STORAGE_KEY,
      JSON.stringify({
        userId: 'existing-anon',
        expiresAt: Date.now() + 60_000,
      })
    );
    let resolvePost: (value: unknown) => void = () => undefined;
    vi.mocked(httpClient.post).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePost = resolve;
        })
    );

    const { store } = createMockAuthStore({
      isAuthenticated: false,
      user: null,
    });
    const tokenStorage = createMockTokenStorage();

    const first = initAnonymousSession(tokenStorage, store);
    const second = initAnonymousSession(tokenStorage, store);
    await vi.waitFor(() => {
      expect(vi.mocked(httpClient.post)).toHaveBeenCalled();
    });
    resolvePost({ accessToken: REFRESHED_AT });
    await Promise.all([first, second]);

    expect(vi.mocked(httpClient.post)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(httpClient.post)).toHaveBeenCalledWith(
      '/auth/refresh',
      {},
      TIMED_REQUEST
    );
  });

  it('coalesces concurrent boot restores behind the knowtis-auth-refresh web lock', async () => {
    const events: string[] = [];
    let queue: Promise<unknown> = Promise.resolve();
    const request = vi.fn(
      (_name: string, callback: () => Promise<unknown>): Promise<unknown> => {
        const run = queue.then(() => callback());
        queue = run.then(
          () => undefined,
          () => undefined
        );
        return run;
      }
    );
    const restoreLocks = stubNavigatorLocks(request);

    try {
      localStorage.setItem(
        ANON_STORAGE_KEY,
        JSON.stringify({
          userId: 'existing-anon',
          expiresAt: Date.now() + 60_000,
        })
      );
      vi.mocked(httpClient.post).mockImplementation(async () => {
        events.push('start');
        await new Promise((resolve) => setTimeout(resolve, 0));
        events.push('end');
        return { accessToken: REFRESHED_AT };
      });

      const { store } = createMockAuthStore({
        isAuthenticated: false,
        user: null,
      });
      const tokenStorage = createMockTokenStorage();

      await Promise.all([
        initAnonymousSession(tokenStorage, store),
        initAnonymousSession(tokenStorage, store),
      ]);

      expect(request).toHaveBeenCalledWith(
        'knowtis-auth-refresh',
        expect.any(Function)
      );
      expect(vi.mocked(httpClient.post)).toHaveBeenCalledTimes(1);
      expect(events).toEqual(['start', 'end']);
    } finally {
      restoreLocks();
    }
  });

  it('falls back to restoring without a lock when the Web Locks API is unavailable', async () => {
    expect((navigator as { locks?: unknown }).locks).toBeUndefined();
    localStorage.setItem(
      ANON_STORAGE_KEY,
      JSON.stringify({
        userId: 'existing-anon',
        expiresAt: Date.now() + 60_000,
      })
    );
    vi.mocked(httpClient.post).mockResolvedValue({
      accessToken: REFRESHED_AT,
    });

    const { store, state } = createMockAuthStore({
      isAuthenticated: false,
      user: null,
    });
    const tokenStorage = createMockTokenStorage();

    await initAnonymousSession(tokenStorage, store);

    expect(state.setUser).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'existing-anon', isAnonymous: true })
    );
  });

  it('keeps the marker and stays unauthenticated when the refresh fails at network level', async () => {
    localStorage.setItem(
      ANON_STORAGE_KEY,
      JSON.stringify({
        userId: 'existing-anon',
        expiresAt: Date.now() + 60_000,
      })
    );
    vi.mocked(httpClient.post).mockRejectedValue(
      new ApiClientError('Failed to fetch', 0, 'NETWORK_ERROR')
    );

    const { store, state } = createMockAuthStore({
      isAuthenticated: false,
      user: null,
    });
    const tokenStorage = createMockTokenStorage();

    await initAnonymousSession(tokenStorage, store);

    expect(localStorage.getItem(ANON_STORAGE_KEY)).not.toBeNull();
    expect(vi.mocked(httpClient.post)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(httpClient.post)).not.toHaveBeenCalledWith(
      '/auth/anonymous',
      expect.anything(),
      expect.anything()
    );
    expect(state.setUser).not.toHaveBeenCalled();
    expect(state.setLoading).toHaveBeenCalledWith(false);
  });

  it('keeps the legacy token marker when the migration fails at network level', async () => {
    const legacyMarker = JSON.stringify({
      userId: 'legacy-anon',
      accessToken: 'legacy-jwt',
      expiresAt: Date.now() + 60_000,
    });
    localStorage.setItem(ANON_STORAGE_KEY, legacyMarker);
    vi.mocked(httpClient.post).mockRejectedValue(
      new ApiClientError('Failed to fetch', 0, 'NETWORK_ERROR')
    );

    const { store, state } = createMockAuthStore({
      isAuthenticated: false,
      user: null,
    });
    const tokenStorage = createMockTokenStorage();

    await initAnonymousSession(tokenStorage, store);

    expect(localStorage.getItem(ANON_STORAGE_KEY)).toBe(legacyMarker);
    expect(vi.mocked(httpClient.post)).toHaveBeenCalledTimes(1);
    expect(state.setLoading).toHaveBeenCalledWith(false);
  });

  it('removes an expired marker and creates a fresh session', async () => {
    localStorage.setItem(
      ANON_STORAGE_KEY,
      JSON.stringify({ userId: 'old-anon', expiresAt: Date.now() - 1_000 })
    );
    vi.mocked(httpClient.post).mockResolvedValue({
      user: { id: 'new-anon', name: 'Anonymous', isAnonymous: true },
      accessToken: 'new-at',
    });

    const { store } = createMockAuthStore({
      isAuthenticated: false,
      user: null,
    });
    const tokenStorage = createMockTokenStorage();

    await initAnonymousSession(tokenStorage, store);

    expect(vi.mocked(httpClient.post)).toHaveBeenCalledWith(
      '/auth/anonymous',
      {},
      TIMED_REQUEST
    );
    expect(vi.mocked(httpClient.post)).not.toHaveBeenCalledWith(
      '/auth/refresh',
      expect.anything(),
      expect.anything()
    );
  });
});

describe('initAnonymousSession with a refresh-token vault', () => {
  function createMockVault(stored: string | null = null) {
    return {
      read: vi.fn<RefreshTokenVault['read']>().mockResolvedValue(stored),
      write: vi.fn<RefreshTokenVault['write']>().mockResolvedValue(undefined),
      clear: vi.fn<RefreshTokenVault['clear']>().mockResolvedValue(undefined),
    };
  }

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('writes the refresh token of a new native session to the vault', async () => {
    vi.mocked(httpClient.post).mockResolvedValue({
      user: { id: 'new-anon', name: 'Anonymous', isAnonymous: true },
      accessToken: 'new-at',
      refreshToken: 'anon-rt',
    });
    const vault = createMockVault();
    const { store } = createMockAuthStore();
    const tokenStorage = createMockTokenStorage();

    await initAnonymousSession(tokenStorage, store, vault);

    expect(vault.write).toHaveBeenCalledWith('anon-rt');
    expect(tokenStorage.setAccessToken).toHaveBeenCalledWith('new-at');
  });

  it('restores a stored native session with the token from the vault', async () => {
    localStorage.setItem(
      ANON_STORAGE_KEY,
      JSON.stringify({
        userId: 'existing-anon',
        expiresAt: Date.now() + 60_000,
      })
    );
    vi.mocked(httpClient.post).mockResolvedValue({
      accessToken: REFRESHED_AT,
      refreshToken: 'rotated-rt',
    });
    const vault = createMockVault('stored-rt');
    const { store, state } = createMockAuthStore();

    await initAnonymousSession(createMockTokenStorage(), store, vault);

    expect(vi.mocked(httpClient.post)).toHaveBeenCalledWith(
      '/auth/refresh',
      { refreshToken: 'stored-rt' },
      TIMED_REQUEST
    );
    expect(vault.write).toHaveBeenCalledWith('rotated-rt');
    expect(state.setUser).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'existing-anon', isAnonymous: true })
    );
  });

  it('starts no session when a native response carries no refresh token', async () => {
    vi.mocked(httpClient.post).mockResolvedValue({
      user: { id: 'new-anon', name: 'Anonymous', isAnonymous: true },
      accessToken: 'new-at',
    });
    const vault = createMockVault();
    const { store, state } = createMockAuthStore();
    const tokenStorage = createMockTokenStorage();

    await initAnonymousSession(tokenStorage, store, vault);

    expect(vault.write).not.toHaveBeenCalled();
    expect(tokenStorage.setAccessToken).not.toHaveBeenCalled();
    expect(state.setUser).not.toHaveBeenCalled();
    expect(state.setLoading).toHaveBeenCalledWith(false);
  });
});

import { createElement } from 'react';

import { act, renderHook } from '@testing-library/react';

import { useSessionManager } from '../hooks/use-session-manager';
import { AuthProvider } from '../provider/auth-provider';
import { createTokenStorage } from '../storage/token-storage';
import { createAuthStore } from '../store/auth.store';
import type { AuthApiAdapter, AuthUserProfile } from '../types';

function createJwt(expSeconds: number): string {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = btoa(JSON.stringify({ sub: '1', exp: expSeconds }));
  return `${header}.${body}.fake-signature`;
}

function createMockApi(
  overrides: Partial<AuthApiAdapter> = {}
): AuthApiAdapter {
  return {
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn().mockResolvedValue(undefined),
    refreshToken: vi.fn().mockResolvedValue({ accessToken: 'new-token' }),
    getProfile: vi.fn().mockResolvedValue({} as AuthUserProfile),
    forgotPassword: vi.fn(),
    resetPassword: vi.fn(),
    verifyEmail: vi.fn(),
    verifyEmailCode: vi.fn(),
    resendVerification: vi.fn(),
    ...overrides,
  };
}

function setup(apiOverrides: Partial<AuthApiAdapter> = {}) {
  const tokenStorage = createTokenStorage();
  const store = createAuthStore({
    tokenStorage,
    storageKey: `test-session-${Date.now()}`,
  });
  const api = createMockApi(apiOverrides);

  const wrapper = ({ children }: { children: React.ReactNode }) =>
    createElement(AuthProvider, { api, tokenStorage, store, children });

  return { tokenStorage, store, api, wrapper };
}

describe('useSessionManager', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('bootstrap validation', () => {
    it('should set isLoading=false when not authenticated', () => {
      const { store, wrapper } = setup();

      renderHook(() => useSessionManager(), { wrapper });

      expect(store.getState().isLoading).toBe(false);
    });

    it('should set isLoading=false when already has token', () => {
      const { store, tokenStorage, wrapper } = setup();

      tokenStorage.setAccessToken('existing-token');
      store.getState().setUser({
        id: '1',
        email: 'test@test.com',
        name: 'Test',
        avatarUrl: null,
      });

      renderHook(() => useSessionManager(), { wrapper });

      expect(store.getState().isLoading).toBe(false);
    });

    it('should attempt refresh when authenticated but no in-memory token', async () => {
      const refreshToken = vi.fn().mockResolvedValue({
        accessToken: createJwt(Math.floor(Date.now() / 1000) + 900),
      });
      const { store, wrapper } = setup({ refreshToken });

      store.setState({
        isAuthenticated: true,
        isLoading: true,
        user: { id: '1', email: 'a@b.com', name: 'Test', avatarUrl: null },
      });

      await act(async () => {
        renderHook(() => useSessionManager(), { wrapper });
      });

      expect(refreshToken).toHaveBeenCalledTimes(1);
      expect(store.getState().isLoading).toBe(false);
    });

    it('should logout when refresh fails on bootstrap', async () => {
      const refreshToken = vi.fn().mockRejectedValue(new Error('expired'));
      const { store, wrapper } = setup({ refreshToken });

      store.setState({
        isAuthenticated: true,
        isLoading: true,
        user: { id: '1', email: 'a@b.com', name: 'Test', avatarUrl: null },
      });

      await act(async () => {
        renderHook(() => useSessionManager(), { wrapper });
      });

      expect(store.getState().isAuthenticated).toBe(false);
      expect(store.getState().user).toBeNull();
    });

    it('keeps the session when the failure is classified as non-terminal', async () => {
      const failure = new Error('service unavailable');
      const refreshToken = vi.fn().mockRejectedValue(failure);
      const { store, wrapper } = setup({ refreshToken });

      store.setState({
        isAuthenticated: true,
        isLoading: true,
        user: { id: '1', email: 'a@b.com', name: 'Test', avatarUrl: null },
      });

      const isTerminalRefreshFailure = vi.fn().mockReturnValue(false);
      await act(async () => {
        renderHook(() => useSessionManager({ isTerminalRefreshFailure }), {
          wrapper,
        });
      });

      expect(isTerminalRefreshFailure).toHaveBeenCalledWith(failure);
      expect(store.getState().isAuthenticated).toBe(true);
      expect(store.getState().user).not.toBeNull();
      expect(store.getState().isLoading).toBe(false);
    });
  });

  describe('proactive refresh timer', () => {
    it('should schedule refresh before token expiry', async () => {
      const now = Date.now();
      const expiresInMs = 900_000; // 15 minutes
      const token = createJwt(Math.floor((now + expiresInMs) / 1000));

      const refreshToken = vi.fn().mockResolvedValue({ accessToken: token });
      const { tokenStorage, store, wrapper } = setup({ refreshToken });

      tokenStorage.setAccessToken(token);
      store.getState().setUser({
        id: '1',
        email: 'a@b.com',
        name: 'Test',
        avatarUrl: null,
      });

      renderHook(() => useSessionManager({ refreshMarginMs: 60_000 }), {
        wrapper,
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(expiresInMs - 60_000 + 100);
      });

      expect(refreshToken).toHaveBeenCalled();
    });
  });

  describe('visibility change handler', () => {
    it('should refresh when tab becomes visible and token is missing', async () => {
      const refreshToken = vi.fn().mockResolvedValue({
        accessToken: createJwt(Math.floor(Date.now() / 1000) + 900),
      });
      const { store, tokenStorage, wrapper } = setup({ refreshToken });

      tokenStorage.setAccessToken(
        createJwt(Math.floor(Date.now() / 1000) + 900)
      );
      store.getState().setUser({
        id: '1',
        email: 'a@b.com',
        name: 'Test',
        avatarUrl: null,
      });

      renderHook(() => useSessionManager(), { wrapper });

      tokenStorage.clearTokens();
      store.setState({ isAuthenticated: true });
      refreshToken.mockClear();

      Object.defineProperty(document, 'visibilityState', {
        value: 'visible',
        writable: true,
        configurable: true,
      });

      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });

      expect(refreshToken).toHaveBeenCalledTimes(1);
    });

    it('should not refresh when not authenticated', () => {
      const refreshToken = vi.fn();
      const { wrapper } = setup({ refreshToken });

      renderHook(() => useSessionManager(), { wrapper });
      refreshToken.mockClear();

      Object.defineProperty(document, 'visibilityState', {
        value: 'visible',
        writable: true,
        configurable: true,
      });
      document.dispatchEvent(new Event('visibilitychange'));

      expect(refreshToken).not.toHaveBeenCalled();
    });
  });

  describe('anonymous sessions', () => {
    const anonymousUser = {
      id: 'anon-1',
      email: '',
      name: 'Anonymous',
      avatarUrl: null,
      isAnonymous: true,
    };

    it('does not refresh on bootstrap and leaves the session in place', async () => {
      const refreshToken = vi.fn();
      const { store, wrapper } = setup({ refreshToken });

      store.setState({
        isAuthenticated: true,
        isLoading: true,
        user: anonymousUser,
      });

      await act(async () => {
        renderHook(() => useSessionManager(), { wrapper });
      });

      expect(refreshToken).not.toHaveBeenCalled();
      expect(store.getState().isLoading).toBe(false);
      expect(store.getState().isAuthenticated).toBe(true);
    });

    it('lets the access token expire instead of refreshing before exp or on visibility', async () => {
      const expiresInMs = 900_000;
      const token = createJwt(Math.floor((Date.now() + expiresInMs) / 1000));
      const refreshToken = vi.fn();
      const { tokenStorage, store, wrapper } = setup({ refreshToken });

      tokenStorage.setAccessToken(token);
      store.getState().setUser(anonymousUser);

      renderHook(() => useSessionManager({ refreshMarginMs: 60_000 }), {
        wrapper,
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(expiresInMs + 100);
      });

      Object.defineProperty(document, 'visibilityState', {
        value: 'visible',
        writable: true,
        configurable: true,
      });
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });

      expect(refreshToken).not.toHaveBeenCalled();
      expect(store.getState().isAuthenticated).toBe(true);
    });
  });

  describe('when the user changes after mount', () => {
    const TOKEN_TTL_MS = 900_000;
    const guest: AuthUserProfile = {
      id: 'anon-1',
      email: '',
      name: 'Anonymous',
      avatarUrl: null,
      isAnonymous: true,
    };
    const accountA: AuthUserProfile = {
      id: 'user-a',
      email: 'a@b.com',
      name: 'A',
      avatarUrl: null,
    };
    const accountB: AuthUserProfile = {
      id: 'user-b',
      email: 'b@b.com',
      name: 'B',
      avatarUrl: null,
    };

    type Session = ReturnType<typeof setup>;

    function signIn(
      { tokenStorage, store }: Session,
      user: AuthUserProfile
    ): void {
      act(() => {
        tokenStorage.setAccessToken(
          createJwt(Math.floor((Date.now() + TOKEN_TTL_MS) / 1000))
        );
        store.getState().setUser(user);
      });
    }

    function signOut({ store }: Session): void {
      act(() => store.getState().logout());
    }

    function mountSignedInAs(
      user: AuthUserProfile,
      apiOverrides: Partial<AuthApiAdapter> = {}
    ): Session {
      const session = setup(apiOverrides);
      signIn(session, user);
      renderHook(() => useSessionManager(), { wrapper: session.wrapper });
      return session;
    }

    async function advance(ms: number): Promise<void> {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    }

    async function resumeTab(): Promise<void> {
      Object.defineProperty(document, 'visibilityState', {
        value: 'visible',
        writable: true,
        configurable: true,
      });
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
    }

    function deferredRefresh() {
      const { promise, reject } =
        Promise.withResolvers<
          Awaited<ReturnType<AuthApiAdapter['refreshToken']>>
        >();
      return {
        refreshToken: vi.fn(() => promise),
        fail: () =>
          act(async () => {
            reject(new Error('refresh token revoked'));
          }),
      };
    }

    it('refreshes before exp once a guest signs in', async () => {
      const session = mountSignedInAs(guest);

      signIn(session, accountA);
      await advance(TOKEN_TTL_MS - 65_000);
      expect(session.api.refreshToken).not.toHaveBeenCalled();
      await advance(10_000);

      expect(session.api.refreshToken).toHaveBeenCalledTimes(1);
    });

    it('refreshes before exp once a signed-out visitor signs in', async () => {
      const session = setup();
      renderHook(() => useSessionManager(), { wrapper: session.wrapper });

      signIn(session, accountA);
      await advance(TOKEN_TTL_MS - 55_000);

      expect(session.api.refreshToken).toHaveBeenCalledTimes(1);
    });

    it('refreshes on resume once a guest signs in', async () => {
      const session = mountSignedInAs(guest);

      signIn(session, accountA);
      session.tokenStorage.clearTokens();
      await resumeTab();

      expect(session.api.refreshToken).toHaveBeenCalledTimes(1);
    });

    it('leaves a guest that replaces the account alone', async () => {
      const session = mountSignedInAs(accountA);

      signOut(session);
      signIn(session, guest);
      await advance(TOKEN_TTL_MS + 1_000);
      await resumeTab();

      expect(session.api.refreshToken).not.toHaveBeenCalled();
      expect(session.store.getState().user).toEqual(guest);
    });

    it('stops refreshing once the account signs out', async () => {
      const session = mountSignedInAs(accountA);

      signOut(session);
      await advance(TOKEN_TTL_MS);
      await resumeTab();

      expect(session.api.refreshToken).not.toHaveBeenCalled();
    });

    it('follows the token of the account it switched to', async () => {
      const session = mountSignedInAs(accountA);

      await advance(TOKEN_TTL_MS / 2);
      signIn(session, accountB);
      await advance(TOKEN_TTL_MS / 2);
      expect(session.api.refreshToken).not.toHaveBeenCalled();
      await advance(TOKEN_TTL_MS / 2);

      expect(session.api.refreshToken).toHaveBeenCalledTimes(1);
    });

    const inFlightRefreshes: [string, (session: Session) => Promise<void>][] = [
      [
        'bootstrap',
        async ({ store, wrapper }) => {
          store.getState().setUser(accountA);
          renderHook(() => useSessionManager(), { wrapper });
        },
      ],
      [
        'proactive',
        async (session) => {
          signIn(session, accountA);
          renderHook(() => useSessionManager(), { wrapper: session.wrapper });
          await advance(TOKEN_TTL_MS - 55_000);
        },
      ],
      [
        'resume',
        async (session) => {
          signIn(session, accountA);
          renderHook(() => useSessionManager(), { wrapper: session.wrapper });
          session.tokenStorage.clearTokens();
          await resumeTab();
        },
      ],
    ];

    describe.each(inFlightRefreshes)(
      'with a %s refresh in flight',
      (_path, startRefresh) => {
        it.each([
          ['another account', accountB],
          ['a guest', guest],
          ['a new session of the same account', accountA],
        ])('keeps %s signed in when it fails', async (_next, nextUser) => {
          const { refreshToken, fail } = deferredRefresh();
          const session = setup({ refreshToken });
          await startRefresh(session);
          expect(refreshToken).toHaveBeenCalledTimes(1);

          signOut(session);
          signIn(session, nextUser);
          await fail();

          expect(session.store.getState().user).toEqual(nextUser);
          expect(session.tokenStorage.hasTokens()).toBe(true);
        });

        it('keeps the account signed in when it signed in again without a sign-out', async () => {
          const { refreshToken, fail } = deferredRefresh();
          const session = setup({ refreshToken });
          await startRefresh(session);

          signIn(session, accountA);
          await fail();

          expect(session.store.getState().user).toEqual(accountA);
          expect(session.tokenStorage.hasTokens()).toBe(true);
        });

        it('signs the account out when its token was only cleared meanwhile', async () => {
          const { refreshToken, fail } = deferredRefresh();
          const session = setup({ refreshToken });
          await startRefresh(session);

          act(() => session.tokenStorage.clearTokens());
          await fail();

          expect(session.store.getState().user).toBeNull();
        });

        it('does not overwrite the login another tab stored after the sign-out', async () => {
          const { refreshToken, fail } = deferredRefresh();
          const session = setup({ refreshToken });
          await startRefresh(session);

          signOut(session);
          const storageKey = session.store.persist.getOptions().name as string;
          localStorage.setItem(storageKey, 'login from another tab');
          await fail();

          expect(localStorage.getItem(storageKey)).toBe(
            'login from another tab'
          );
        });

        it('signs the account out when it fails after a profile sync', async () => {
          const { refreshToken, fail } = deferredRefresh();
          const session = setup({ refreshToken });
          await startRefresh(session);

          act(() =>
            session.store.getState().setUser({ ...accountA, name: 'Renamed' })
          );
          await fail();

          expect(session.store.getState().user).toBeNull();
        });
      }
    );
  });
});

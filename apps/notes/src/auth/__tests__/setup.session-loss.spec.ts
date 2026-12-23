import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { agentClient, aiClient, httpClient } from '@knowtis/api-client';

import { AUTH_STORAGE_KEY } from '../constants';

const redirectToLogin = vi.hoisted(() => vi.fn());

vi.mock('../redirect-to-login', () => ({
  redirectToLoginWithReload: redirectToLogin,
}));

const fetchMock = vi.fn();
const onAgentSessionExpired = vi.spyOn(agentClient, 'setSessionExpiredHandler');
const onAiSessionExpired = vi.spyOn(aiClient, 'setSessionExpiredHandler');
const { authApi, authStore, refreshAccessToken, tokenStorage } =
  await import('../setup');
const [[expireAgentSession], [expireAiSession]] = [
  onAgentSessionExpired.mock.calls[0],
  onAiSessionExpired.mock.calls[0],
];

function pathOf(url: string): string {
  return new URL(url).pathname.replace('/api/v1', '');
}

function sentPaths(): string[] {
  return fetchMock.mock.calls.map(([url]) => pathOf(url));
}

describe('losing the session of a registered user', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockImplementation(
      async () => new Response(null, { status: 204 })
    );
    authStore.getState().setUser({
      id: 'user-1',
      email: 'a@b.com',
      name: 'Test',
      avatarUrl: null,
    });
  });

  afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it.each([
    ['copilot', expireAgentSession],
    ['AI', expireAiSession],
  ])(
    'ends it on the server when the %s socket gives up',
    async (_label, expire) => {
      expire?.();

      await vi.waitFor(() => expect(redirectToLogin).toHaveBeenCalledOnce());
      expect(sentPaths()).toEqual(['/auth/logout']);
      expect(authStore.getState().isAuthenticated).toBe(false);
    }
  );

  it('ends it once when both sockets give up together', async () => {
    expireAgentSession?.();
    expireAiSession?.();

    await vi.waitFor(() => expect(redirectToLogin).toHaveBeenCalled());
    expect(redirectToLogin).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('ends it when a request finds that the API refuses to refresh it', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/auth/logout')
        ? new Response(null, { status: 204 })
        : new Response('{}', { status: 401 })
    );

    await httpClient.get('/notes').catch((error: unknown) => error);

    await vi.waitFor(() => expect(redirectToLogin).toHaveBeenCalledOnce());
    expect(sentPaths()).toEqual(['/notes', '/auth/refresh', '/auth/logout']);
    expect(authStore.getState().isAuthenticated).toBe(false);
  });

  it('ends it once for a request and a socket that notice together', async () => {
    const answers = new Map<string, (response: Response) => void>();
    const answer = async (path: string, status: number) => {
      await vi.waitFor(() => expect(answers.has(path)).toBe(true));
      answers.get(path)?.(new Response(null, { status }));
    };
    fetchMock.mockImplementation(
      (url: string) =>
        new Promise((resolve) => answers.set(pathOf(url), resolve))
    );

    const request = httpClient.get('/notes').catch((error: unknown) => error);
    const socket = refreshAccessToken().then((outcome) => {
      expect(outcome).toBe('rejected');
      expireAgentSession?.();
    });
    await answer('/notes', 401);
    await answer('/auth/refresh', 401);
    await Promise.all([request, socket]);
    await answer('/auth/logout', 204);

    await vi.waitFor(() => expect(redirectToLogin).toHaveBeenCalled());
    expect(redirectToLogin).toHaveBeenCalledOnce();
    expect(sentPaths()).toEqual(['/notes', '/auth/refresh', '/auth/logout']);
  });

  it('waits for the logout of the menu before it leaves the page', async () => {
    let answerRevoke: (response: Response) => void = () => undefined;
    fetchMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          answerRevoke = resolve;
        })
    );
    authStore.getState().logout();
    const menuLogout = authApi.logout();
    await vi.waitFor(() => expect(sentPaths()).toEqual(['/auth/logout']));

    expireAgentSession?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(redirectToLogin).not.toHaveBeenCalled();
    answerRevoke(new Response(null, { status: 204 }));
    await menuLogout;

    await vi.waitFor(() => expect(redirectToLogin).toHaveBeenCalledOnce());
    expect(sentPaths()).toEqual(['/auth/logout']);
  });

  const EMPTY_SESSION = JSON.stringify({
    state: { user: null, isAuthenticated: false },
  });

  /** The event of the other tab, and time for whatever this one starts. */
  async function hearAnEmptySession(): Promise<void> {
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: AUTH_STORAGE_KEY,
        newValue: EMPTY_SESSION,
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it('goes to the login without a request or a write when another tab logged out', async () => {
    localStorage.setItem(AUTH_STORAGE_KEY, EMPTY_SESSION);
    const write = vi.spyOn(Storage.prototype, 'setItem');

    await hearAnEmptySession();

    expect(redirectToLogin).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('drops the access token, so a user who cancels the navigation is not left signed in', async () => {
    tokenStorage.setAccessToken('access-token');

    await hearAnEmptySession();

    expect(tokenStorage.hasTokens()).toBe(false);
  });

  describe.each([
    ['the same account', { id: 'user-1' }],
    ['another account', { id: 'user-2' }],
    ['a guest', { id: 'guest-1', isAnonymous: true }],
  ])(
    'when %s signed in before this tab heard of the logout',
    (_label, user) => {
      const stored = JSON.stringify({ state: { user, isAuthenticated: true } });

      beforeEach(() => localStorage.setItem(AUTH_STORAGE_KEY, stored));

      it.each([
        ['it can read that login', stored],
        ['storage still reads as signed out', EMPTY_SESSION],
      ])('leaves that login alone while %s', async (_case, readable) => {
        const read = vi
          .spyOn(Storage.prototype, 'getItem')
          .mockReturnValue(readable);

        await hearAnEmptySession();

        read.mockRestore();
        expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(stored);
        expect(redirectToLogin).toHaveBeenCalledOnce();
        expect(fetchMock).not.toHaveBeenCalled();
      });
    }
  );

  it('keeps a guest where they are when another tab opens the app for the first time', async () => {
    const guest = {
      id: 'guest-1',
      email: '',
      name: 'Guest',
      avatarUrl: null,
      isAnonymous: true,
    };
    authStore.getState().setUser(guest);
    localStorage.setItem(AUTH_STORAGE_KEY, EMPTY_SESSION);

    await hearAnEmptySession();

    expect(authStore.getState().user).toEqual(guest);
    expect(redirectToLogin).not.toHaveBeenCalled();
  });

  it('stays where it is when another tab opens the app and nobody is signed in', async () => {
    authStore.getState().logout();

    await hearAnEmptySession();

    expect(redirectToLogin).not.toHaveBeenCalled();
  });
});

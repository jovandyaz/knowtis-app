import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { agentClient, aiClient, httpClient } from '@knowtis/api-client';

import { AUTH_STORAGE_KEY } from '../constants';

const redirectToLogin = vi.hoisted(() => vi.fn());
const reloadApp = vi.hoisted(() => vi.fn());

vi.mock('../redirect-to-login', () => ({
  redirectToLoginWithReload: redirectToLogin,
}));
vi.mock('../reload-app', () => ({ reloadApp }));

const fetchMock = vi.fn();
const onAgentSessionExpired = vi.spyOn(agentClient, 'setSessionExpiredHandler');
const onAiSessionExpired = vi.spyOn(aiClient, 'setSessionExpiredHandler');
const { authApi, authStore, refreshAccessToken } = await import('../setup');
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

  function hearAnEmptySessionFromAnotherTab(stored = EMPTY_SESSION) {
    localStorage.setItem(AUTH_STORAGE_KEY, stored);
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: AUTH_STORAGE_KEY,
        newValue: EMPTY_SESSION,
      })
    );
  }

  it('asks nothing of the server when another tab logged out', async () => {
    hearAnEmptySessionFromAnotherTab();

    await vi.waitFor(() => expect(redirectToLogin).toHaveBeenCalledOnce());
    expect(authStore.getState().isAuthenticated).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['the same account', { id: 'user-1' }],
    ['another account', { id: 'user-2' }],
    ['a guest', { id: 'guest-1', isAnonymous: true }],
  ])(
    'opens as %s that another tab signed in before this one heard of the logout',
    async (_label, user) => {
      const stored = JSON.stringify({ state: { user, isAuthenticated: true } });

      hearAnEmptySessionFromAnotherTab(stored);

      await vi.waitFor(() => expect(reloadApp).toHaveBeenCalledOnce());
      expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(stored);
      expect(redirectToLogin).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it('stays where it is when another tab opens the app and nobody is signed in', async () => {
    authStore.getState().logout();

    hearAnEmptySessionFromAnotherTab();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(redirectToLogin).not.toHaveBeenCalled();
  });
});

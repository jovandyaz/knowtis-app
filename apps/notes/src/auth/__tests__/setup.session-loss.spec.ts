import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { agentClient, aiClient } from '@knowtis/api-client';

import { AUTH_STORAGE_KEY } from '../constants';

const redirectToLogin = vi.hoisted(() => vi.fn());

vi.mock('../redirect-to-login', () => ({
  redirectToLoginWithReload: redirectToLogin,
}));

const fetchMock = vi.fn();
const onAgentSessionExpired = vi.spyOn(agentClient, 'setSessionExpiredHandler');
const onAiSessionExpired = vi.spyOn(aiClient, 'setSessionExpiredHandler');
const { authStore } = await import('../setup');
const [[expireAgentSession], [expireAiSession]] = [
  onAgentSessionExpired.mock.calls[0],
  onAiSessionExpired.mock.calls[0],
];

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
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        expect.stringMatching(/\/auth\/logout$/),
      ]);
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

  function hearAnEmptySessionFromAnotherTab() {
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: AUTH_STORAGE_KEY,
        newValue: JSON.stringify({
          state: { user: null, isAuthenticated: false },
        }),
      })
    );
  }

  it('asks nothing of the server when another tab logged out', async () => {
    hearAnEmptySessionFromAnotherTab();

    await vi.waitFor(() => expect(redirectToLogin).toHaveBeenCalledOnce());
    expect(authStore.getState().isAuthenticated).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stays where it is when another tab opens the app and nobody is signed in', async () => {
    authStore.getState().logout();

    hearAnEmptySessionFromAnotherTab();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(redirectToLogin).not.toHaveBeenCalled();
  });
});

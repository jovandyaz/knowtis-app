import type { AuthUserProfile } from '@jovandyaz/auth-react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiClientError } from '@knowtis/api-client';

import { queryClient } from './query-client';

const auth = vi.hoisted(() => ({
  user: null as Partial<AuthUserProfile> | null,
  logoutStore: vi.fn(),
  endSession: vi.fn<() => Promise<void>>(),
  redirect: vi.fn(),
}));

vi.mock('@/auth', async () => ({
  ...(await import('@/auth/perform-session-logout')),
  authApi: { logout: auth.endSession },
  authStore: {
    getState: () => ({ user: auth.user, logout: auth.logoutStore }),
  },
  tokenStorage: { clearTokens: vi.fn() },
  redirectToLoginWithReload: auth.redirect,
}));

function failQueryWith(error: Error): Promise<unknown> {
  return queryClient
    .fetchQuery({ queryKey: ['any'], queryFn: () => Promise.reject(error) })
    .catch((caught: unknown) => caught);
}

function queryRetryPolicy() {
  const retry = queryClient.getDefaultOptions().queries?.retry;
  if (typeof retry !== 'function') {
    throw new Error('the query client has no retry policy');
  }
  return retry;
}

describe('query retry policy', () => {
  it.each([
    ['a 404 for a note that is gone', new ApiClientError('Not found', 404)],
    ['a 403 for a note shared away', new ApiClientError('Forbidden', 403)],
    ['a 401 for a dead session', new ApiClientError('Unauthorized', 401)],
  ])('never repeats %s', (_label, error) => {
    expect(queryRetryPolicy()(0, error)).toBe(false);
  });

  it.each([
    ['a 503', new ApiClientError('Unavailable', 503)],
    [
      'a network failure',
      new ApiClientError('Failed to fetch', 0, 'NETWORK_ERROR'),
    ],
  ])('retries %s once', (_label, error) => {
    const retry = queryRetryPolicy();
    expect([retry(0, error), retry(1, error)]).toEqual([true, false]);
  });
});

describe('a query the API answers with 401', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    queryClient.clear();
  });

  it('ends the session of a registered user, then sends them to login', async () => {
    auth.user = { id: 'user-1' };
    let finishLogout: () => void = () => undefined;
    auth.endSession.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishLogout = resolve;
        })
    );

    await failQueryWith(new ApiClientError('Unauthorized', 401));

    expect(auth.endSession).toHaveBeenCalledOnce();
    expect(auth.redirect).not.toHaveBeenCalled();
    finishLogout();
    await vi.waitFor(() => expect(auth.redirect).toHaveBeenCalledOnce());
    expect(auth.logoutStore).toHaveBeenCalledOnce();
  });

  it.each([
    ['a guest', { id: 'guest-1', isAnonymous: true }],
    ['nobody', null],
  ])('changes nothing for %s', async (_label, user) => {
    auth.user = user;

    await failQueryWith(new ApiClientError('Unauthorized', 401));

    expect(auth.endSession).not.toHaveBeenCalled();
    expect(auth.logoutStore).not.toHaveBeenCalled();
    expect(auth.redirect).not.toHaveBeenCalled();
  });
});

import { RouterProvider } from '@tanstack/react-router';

import { AUTH_STORAGE_KEY } from '@/auth/constants';
import { ROUTES } from '@/config/routes.config';
import { loadPage } from '@/test/load-page';
import { stubDesktopViewport } from '@/test/media-query';
import { USER_ROLE } from '@jovandyaz/auth';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Answer = () => Promise<Response>;

const ADMIN = {
  id: 'user-b',
  email: 'b@knowtis.app',
  name: 'B',
  avatarUrl: null,
};
const STORED_SESSION = JSON.stringify({
  state: { user: ADMIN, isAuthenticated: true },
  version: 0,
});
const ERROR_SCREEN = 'Something went wrong';

const answers: Record<string, Answer> = {};

const status =
  (code: number): Answer =>
  async () =>
    Response.json({}, { status: code });

function serverIsUp(): void {
  answers['/auth/refresh'] = async () =>
    Response.json({ accessToken: 'token' });
  answers['/auth/me'] = async () =>
    Response.json({ user: { ...ADMIN, role: USER_ROLE.ADMIN } });
}

beforeEach(() => {
  localStorage.setItem(AUTH_STORAGE_KEY, STORED_SESSION);
  serverIsUp();
  stubDesktopViewport();
  vi.stubGlobal('fetch', (url: string) => {
    const path = new URL(url).pathname.replace('/api/v1', '');
    return (answers[path] ?? status(404))();
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('booting with a stored session', () => {
  it('leaves a failed boot at the login page on the error screen, not on access denied', async () => {
    answers['/auth/refresh'] = status(503);

    const router = await loadPage(ROUTES.LOGIN);
    render(<RouterProvider router={router} />);

    await waitFor(() =>
      expect(screen.getByText(ERROR_SCREEN)).toBeInTheDocument()
    );
    expect(router.state.location.pathname).toBe(ROUTES.ROOT);
  });

  describe.each(['/auth/refresh', '/auth/me'])('when %s', (endpoint) => {
    const outages: [string, Answer][] = [
      ['answers 503', status(503)],
      ['answers 429', status(429)],
      [
        'cannot be reached',
        () => Promise.reject(new TypeError('Failed to fetch')),
      ],
    ];

    it.each(outages)(
      '%s, keeps the session and shows the error screen',
      async (_outage, answer) => {
        answers[endpoint] = answer;

        const router = await loadPage(ROUTES.USERS);
        render(<RouterProvider router={router} />);

        await waitFor(() =>
          expect(screen.getByText(ERROR_SCREEN)).toBeInTheDocument()
        );
        expect(router.state.location.pathname).toBe(ROUTES.USERS);
        expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(STORED_SESSION);
      }
    );

    it('answers 503 once, opens the page on the next attempt', async () => {
      answers[endpoint] = status(503);
      const router = await loadPage(ROUTES.USERS);
      serverIsUp();

      await router.navigate({ to: ROUTES.AUDIT });

      expect(router.state.location.pathname).toBe(ROUTES.AUDIT);
      expect(router.state.matches.map((match) => match.status)).not.toContain(
        'error'
      );
    });

    it('answers 401, ends at the login page signed out', async () => {
      answers[endpoint] = status(401);

      const router = await loadPage(ROUTES.USERS);

      expect(router.state.location.pathname).toBe(ROUTES.LOGIN);
      expect(localStorage.getItem(AUTH_STORAGE_KEY)).toContain(
        '"isAuthenticated":false'
      );
    });
  });
});

describe('on an admin page', () => {
  const originalLocation = window.location;
  const LISTED_USER = 'listed@knowtis.app';
  const assign = vi.fn();
  const logoutRequest = vi.fn(status(200));

  function sessionDies(): void {
    answers['/auth/refresh'] = status(401);
    answers['/auth/me'] = status(401);
    answers['/admin/users'] = status(401);
  }

  async function openUsersPage() {
    const router = await loadPage(ROUTES.USERS);
    render(<RouterProvider router={router} />);
    await waitFor(() =>
      expect(screen.getByText(LISTED_USER)).toBeInTheDocument()
    );
    const { authStore, tokenStorage } = await import('@/auth/setup');
    const { queryClient } = await import('@/lib/query-client');
    return { authStore, tokenStorage, queryClient };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    answers['/auth/logout'] = logoutRequest;
    answers['/admin/users'] = async () =>
      Response.json({
        items: [
          {
            id: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
            email: LISTED_USER,
            name: 'Listed',
            avatarUrl: null,
            role: USER_ROLE.USER,
            provider: 'local',
            isAnonymous: false,
            createdAt: '2026-01-01T00:00:00.000Z',
            emailVerifiedAt: null,
          },
        ],
        total: 1,
        page: 1,
        limit: 20,
      });
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { href: 'http://localhost/', origin: 'http://localhost', assign },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: originalLocation,
    });
  });

  const discoveries: [
    string,
    (page: Awaited<ReturnType<typeof openUsersPage>>) => void,
  ][] = [
    [
      'a request is refused',
      ({ queryClient }) => void queryClient.invalidateQueries(),
    ],
    [
      'the refresh on resume is refused',
      ({ tokenStorage }) => {
        tokenStorage.clearTokens();
        document.dispatchEvent(new Event('visibilitychange'));
      },
    ],
  ];

  it.each(discoveries)(
    'leaves for the login page when %s, without a server logout',
    async (_discovery, discover) => {
      const page = await openUsersPage();
      sessionDies();

      await act(async () => discover(page));

      await waitFor(() => expect(assign).toHaveBeenCalledWith(ROUTES.LOGIN));
      expect(screen.queryByText(LISTED_USER)).toBeNull();
      expect(logoutRequest).not.toHaveBeenCalled();
    }
  );

  it('stays when another login replaces the session at once', async () => {
    const { authStore } = await openUsersPage();

    act(() => {
      authStore.getState().logout();
      authStore.getState().setUser({ ...ADMIN, role: USER_ROLE.ADMIN });
    });

    expect(assign).not.toHaveBeenCalled();
    expect(screen.getByText(LISTED_USER)).toBeInTheDocument();
  });

  it('signs out once on the server and only goes to the login page', async () => {
    await openUsersPage();

    await act(async () =>
      screen.getByRole('button', { name: 'Sign out' }).click()
    );

    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(logoutRequest).toHaveBeenCalledTimes(1);
    expect(new Set(assign.mock.calls.flat())).toEqual(new Set([ROUTES.LOGIN]));
  });
});

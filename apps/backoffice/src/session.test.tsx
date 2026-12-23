import { RouterProvider } from '@tanstack/react-router';

import { AUTH_STORAGE_KEY } from '@/auth/constants';
import { ROUTES } from '@/config/routes.config';
import { loadPage } from '@/test/load-page';
import { stubDesktopViewport } from '@/test/media-query';
import { USER_ROLE } from '@jovandyaz/auth';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';

type Answer = (init?: RequestInit) => Promise<Response>;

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
const requestedPaths: string[] = [];

const originalLocation = window.location;
const assign = vi.fn();
const reload = vi.fn();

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

/** A test that timed out keeps running, and would render into the next one. */
async function openPage(path: string, signal: AbortSignal) {
  const router = await loadPage(path);
  signal.throwIfAborted();
  render(<RouterProvider router={router} />);
  return router;
}

async function expectOnlyTheErrorScreen(): Promise<void> {
  await waitFor(() =>
    expect(screen.getByText(ERROR_SCREEN)).toBeInTheDocument()
  );
  expect(screen.queryByRole('navigation')).toBeNull();
  expect(requestedPaths.filter((path) => path.startsWith('/admin'))).toEqual(
    []
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  requestedPaths.length = 0;
  localStorage.setItem(AUTH_STORAGE_KEY, STORED_SESSION);
  serverIsUp();
  stubDesktopViewport();
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.replace('/api/v1', '');
    requestedPaths.push(path);
    return (answers[path] ?? status(404))(init);
  });
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      href: 'http://localhost/',
      origin: 'http://localhost',
      assign,
      reload,
    },
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: originalLocation,
  });
  localStorage.clear();
});

describe('booting with a stored session', () => {
  it('leaves a failed boot at the login page on the error screen, not on access denied', async ({
    signal,
  }) => {
    answers['/auth/refresh'] = status(503);

    const router = await openPage(ROUTES.LOGIN, signal);

    await expectOnlyTheErrorScreen();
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

    it.for(outages)(
      '%s, keeps the session and shows the error screen',
      async ([, answer], { signal }) => {
        answers[endpoint] = answer;

        const router = await openPage(ROUTES.USERS, signal);

        await expectOnlyTheErrorScreen();
        expect(router.state.location.pathname).toBe(ROUTES.USERS);
        expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(STORED_SESSION);
      }
    );

    it('answers 503 once, opens the account another tab signed in to meanwhile', async () => {
      const other = { ...ADMIN, id: 'user-c', email: 'c@knowtis.app' };
      answers[endpoint] = status(503);
      const router = await loadPage(ROUTES.USERS);
      answers['/auth/refresh'] = async () =>
        Response.json({ accessToken: 'token-of-c' });
      answers['/auth/me'] = async (init) => {
        const { authorization } = Object.fromEntries(
          new Headers(init?.headers)
        );
        const user = authorization === 'Bearer token-of-c' ? other : ADMIN;
        return Response.json({ user: { ...user, role: USER_ROLE.ADMIN } });
      };
      localStorage.setItem(
        AUTH_STORAGE_KEY,
        STORED_SESSION.replaceAll(ADMIN.id, other.id)
      );

      await router.navigate({ to: ROUTES.AUDIT });

      expect(router.state.location.pathname).toBe(ROUTES.AUDIT);
      expect(localStorage.getItem(AUTH_STORAGE_KEY)).toContain(other.id);
    });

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

describe('on the error screen', () => {
  const RETRY = { name: 'Try again' };
  const SIGN_OUT = { name: 'Sign out' };

  async function openErrorScreen(signal: AbortSignal): Promise<void> {
    answers['/auth/refresh'] = status(503);
    await openPage(ROUTES.USERS, signal);
    await expectOnlyTheErrorScreen();
  }

  it('signs out to a working login form while the server is still down', async ({
    signal,
  }) => {
    answers['/auth/logout'] = status(503);
    await openErrorScreen(signal);

    await userEvent.click(screen.getByRole('button', SIGN_OUT));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(ROUTES.LOGIN));
    cleanup();
    await openPage(ROUTES.LOGIN, signal);

    expect(
      await screen.findByRole('button', { name: 'Sign in' })
    ).toBeInTheDocument();
    expect(screen.queryByText(ERROR_SCREEN)).toBeNull();
  });

  it('signs out when the server never answers', async ({ signal }) => {
    answers['/auth/logout'] = () => new Promise(() => undefined);
    await openErrorScreen(signal);
    vi.useFakeTimers();

    fireEvent.click(screen.getByRole('button', SIGN_OUT));
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(assign).not.toHaveBeenCalled();
    expect(
      screen.getByRole('button', { name: 'Signing out...' })
    ).toBeDisabled();
    expect(screen.queryByRole('button', RETRY)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(10_000));

    expect(assign).toHaveBeenCalledWith(ROUTES.LOGIN);
    expect(localStorage.getItem(AUTH_STORAGE_KEY)).toContain(
      '"isAuthenticated":false'
    );
  });

  it('keeps the session when the visitor retries', async ({ signal }) => {
    await openErrorScreen(signal);

    await userEvent.click(screen.getByRole('button', RETRY));

    expect(reload).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
    expect(requestedPaths).not.toContain('/auth/logout');
    expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(STORED_SESSION);
  });

  it('offers no sign-out to a visitor without a session', async ({
    signal,
  }) => {
    localStorage.clear();
    vi.doMock('@/pages/LoginPage', () => ({
      LoginPage: () => {
        throw new Error('broken page');
      },
    }));
    onTestFinished(() => void vi.doUnmock('@/pages/LoginPage'));

    await openPage(ROUTES.LOGIN, signal);

    await expectOnlyTheErrorScreen();
    expect(screen.getByRole('button', RETRY)).toBeInTheDocument();
    expect(screen.queryByRole('button', SIGN_OUT)).toBeNull();
  });
});

describe('on an admin page', () => {
  const LISTED_USER = 'listed@knowtis.app';
  const logoutRequest = vi.fn(status(200));

  function sessionDies(): void {
    answers['/auth/refresh'] = status(401);
    answers['/auth/me'] = status(401);
    answers['/admin/users'] = status(401);
  }

  async function openUsersPage(signal: AbortSignal) {
    await openPage(ROUTES.USERS, signal);
    await waitFor(() =>
      expect(screen.getByText(LISTED_USER)).toBeInTheDocument()
    );
    const { authStore, tokenStorage } = await import('@/auth/setup');
    const { queryClient } = await import('@/lib/query-client');
    return { authStore, tokenStorage, queryClient };
  }

  beforeEach(() => {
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

  it.for(discoveries)(
    'leaves for the login page when %s, without a server logout',
    async ([, discover], { signal }) => {
      const page = await openUsersPage(signal);
      sessionDies();

      await act(async () => discover(page));

      await waitFor(() => expect(assign).toHaveBeenCalledWith(ROUTES.LOGIN));
      expect(screen.queryByText(LISTED_USER)).toBeNull();
      expect(logoutRequest).not.toHaveBeenCalled();
    }
  );

  it('stays when another login replaces the session at once', async ({
    signal,
  }) => {
    const { authStore } = await openUsersPage(signal);

    act(() => {
      authStore.getState().logout();
      authStore.getState().setUser({ ...ADMIN, role: USER_ROLE.ADMIN });
    });

    expect(assign).not.toHaveBeenCalled();
    expect(screen.getByText(LISTED_USER)).toBeInTheDocument();
  });

  it('signs out once on the server and only goes to the login page', async ({
    signal,
  }) => {
    await openUsersPage(signal);

    await act(async () =>
      screen.getByRole('button', { name: 'Sign out' }).click()
    );

    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(logoutRequest).toHaveBeenCalledTimes(1);
    expect(new Set(assign.mock.calls.flat())).toEqual(new Set([ROUTES.LOGIN]));
  });
});

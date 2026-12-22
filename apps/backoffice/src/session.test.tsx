import { RouterProvider } from '@tanstack/react-router';

import { AUTH_STORAGE_KEY } from '@/auth/constants';
import { ROUTES } from '@/config/routes.config';
import { loadPage } from '@/test/load-page';
import { stubDesktopViewport } from '@/test/media-query';
import { USER_ROLE } from '@jovandyaz/auth';
import { render, screen, waitFor } from '@testing-library/react';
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

describe('booting with a stored session', () => {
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

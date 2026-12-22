import { createMemoryHistory, createRouter } from '@tanstack/react-router';

import { AUTH_STORAGE_KEY } from '@/auth/constants';
import { ROUTES } from '@/config/routes.config';
import { USER_ROLE, type UserRole } from '@jovandyaz/auth';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { refreshToken, getProfile } = vi.hoisted(() => ({
  refreshToken: vi.fn(),
  getProfile: vi.fn(),
}));

vi.mock('@/auth/auth-api-adapter', () => ({
  createBackofficeAuthApi: () => ({
    login: vi.fn(),
    logout: vi.fn(),
    refreshToken,
    getProfile,
  }),
}));

const STORED_USER = {
  id: 'user-1',
  email: 'ada@knowtis.app',
  name: 'Ada',
  avatarUrl: null,
};

/** The role never reaches storage, so only the profile fetch can supply it. */
function storeSession(role: UserRole): void {
  localStorage.setItem(
    AUTH_STORAGE_KEY,
    JSON.stringify({
      state: { user: STORED_USER, isAuthenticated: true },
      version: 0,
    })
  );
  refreshToken.mockResolvedValue({ accessToken: 'access-token' });
  getProfile.mockResolvedValue({ ...STORED_USER, role });
}

async function loadPage(path: string): Promise<string> {
  vi.resetModules();
  const { routeTree } = await import('./routeTree.gen');
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await router.load();
  return router.state.location.pathname;
}

describe('loading a page outside the admin layout', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  describe(ROUTES.FORBIDDEN, () => {
    it('sends a signed-out visitor to the login page', async () => {
      expect(await loadPage(ROUTES.FORBIDDEN)).toBe(ROUTES.LOGIN);
    });

    it('sends an admin to the dashboard', async () => {
      storeSession(USER_ROLE.ADMIN);

      expect(await loadPage(ROUTES.FORBIDDEN)).toBe(ROUTES.ROOT);
    });

    it('keeps a non-admin on it', async () => {
      storeSession(USER_ROLE.USER);

      expect(await loadPage(ROUTES.FORBIDDEN)).toBe(ROUTES.FORBIDDEN);
    });
  });

  describe(ROUTES.LOGIN, () => {
    it('keeps a signed-out visitor on it', async () => {
      expect(await loadPage(ROUTES.LOGIN)).toBe(ROUTES.LOGIN);
    });

    it('sends an admin to the dashboard', async () => {
      storeSession(USER_ROLE.ADMIN);

      expect(await loadPage(ROUTES.LOGIN)).toBe(ROUTES.ROOT);
    });

    it('sends a non-admin to the access denied page', async () => {
      storeSession(USER_ROLE.USER);

      expect(await loadPage(ROUTES.LOGIN)).toBe(ROUTES.FORBIDDEN);
    });
  });
});

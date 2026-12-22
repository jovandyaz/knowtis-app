import {
  createAuthStore,
  createTokenStorage,
  type AuthStoreInstance,
  type TokenStorage,
} from '@jovandyaz/auth-react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { performSessionLogout } from '../perform-session-logout';

const REGISTERED = {
  id: 'user-1',
  email: 'a@b.com',
  name: 'Test',
  avatarUrl: null,
};

describe('performSessionLogout', () => {
  let tokenStorage: TokenStorage;
  let authStore: AuthStoreInstance;
  let endServerSession: () => void;
  const logout = vi.fn<() => Promise<void>>();
  const redirect = vi.fn();

  beforeEach(() => {
    localStorage.clear();
    vi.resetAllMocks();
    logout.mockImplementation(
      () =>
        new Promise((resolve) => {
          endServerSession = resolve;
        })
    );
    tokenStorage = createTokenStorage();
    tokenStorage.setAccessToken('at');
    authStore = createAuthStore({ tokenStorage, storageKey: 'test-auth' });
  });

  it('ends the session of a registered user before it redirects', async () => {
    authStore.getState().setUser(REGISTERED);

    const leaving = performSessionLogout({
      authApi: { logout },
      authStore,
      tokenStorage,
      redirect,
    });

    expect(logout).toHaveBeenCalledOnce();
    expect(tokenStorage.hasTokens()).toBe(false);
    expect(redirect).not.toHaveBeenCalled();
    endServerSession();
    await leaving;
    expect(authStore.getState().user).toBeNull();
    expect(redirect).toHaveBeenCalledOnce();
  });

  it('never ends the session of a guest, whose only credential it is', async () => {
    authStore.getState().setUser({ ...REGISTERED, isAnonymous: true });

    await performSessionLogout({
      authApi: { logout },
      authStore,
      tokenStorage,
      redirect,
    });

    expect(logout).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
    expect(authStore.getState().user).toBeNull();
    expect(tokenStorage.hasTokens()).toBe(false);
  });

  it('ends no session when it does not know whose it is', async () => {
    await performSessionLogout({
      authApi: { logout },
      authStore,
      tokenStorage,
      redirect,
    });

    expect(logout).not.toHaveBeenCalled();
    expect(redirect).toHaveBeenCalledOnce();
  });

  it('leaves the server alone when another tab already logged out', async () => {
    authStore.getState().setUser(REGISTERED);

    await performSessionLogout({
      authApi: null,
      authStore,
      tokenStorage,
      redirect,
    });

    expect(authStore.getState().user).toBeNull();
    expect(redirect).toHaveBeenCalledOnce();
  });
});

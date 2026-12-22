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
  let endSession: () => void;
  const logout = vi.fn<() => Promise<void>>();
  const redirect = vi.fn();

  beforeEach(() => {
    localStorage.clear();
    vi.resetAllMocks();
    logout.mockImplementation(
      () =>
        new Promise((resolve) => {
          endSession = resolve;
        })
    );
    tokenStorage = createTokenStorage();
    tokenStorage.setAccessToken('at');
    authStore = createAuthStore({ tokenStorage, storageKey: 'test-auth' });
  });

  it('signs a registered user out at once and redirects when the session ended', async () => {
    authStore.getState().setUser(REGISTERED);

    const leaving = performSessionLogout({
      authApi: { logout },
      authStore,
      redirect,
    });

    expect(logout).toHaveBeenCalledOnce();
    expect(tokenStorage.hasTokens()).toBe(false);
    expect(authStore.getState().user).toBeNull();
    expect(redirect).not.toHaveBeenCalled();
    endSession();
    await leaving;
    expect(redirect).toHaveBeenCalledOnce();
  });

  it('ends one session, once, for requests that fail together', async () => {
    authStore.getState().setUser(REGISTERED);
    const leave = () =>
      performSessionLogout({ authApi: { logout }, authStore, redirect });

    const leaving = [leave(), leave(), leave()];
    endSession();
    await Promise.all(leaving);

    expect(logout).toHaveBeenCalledOnce();
    expect(redirect).toHaveBeenCalledOnce();
  });

  it('ends the next session too', async () => {
    logout.mockResolvedValue(undefined);
    for (const user of [REGISTERED, { ...REGISTERED, id: 'user-2' }]) {
      authStore.getState().setUser(user);
      await performSessionLogout({ authApi: { logout }, authStore, redirect });
    }

    expect(logout).toHaveBeenCalledTimes(2);
  });

  it('never ends the session of a guest, whose only credential it is', async () => {
    authStore.getState().setUser({ ...REGISTERED, isAnonymous: true });

    await performSessionLogout({
      authApi: { logout },
      authStore,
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
      redirect,
    });

    expect(logout).not.toHaveBeenCalled();
    expect(redirect).toHaveBeenCalledOnce();
  });

  it('writes nothing over the login of another tab when nobody is signed in here', async () => {
    const elsewhere = JSON.stringify({
      state: { user: REGISTERED, isAuthenticated: true },
      version: 0,
    });
    localStorage.setItem('test-auth', elsewhere);

    await performSessionLogout({ authApi: { logout }, authStore, redirect });

    expect(localStorage.getItem('test-auth')).toBe(elsewhere);
    expect(redirect).toHaveBeenCalledOnce();
  });

  it('leaves the server alone when another tab already logged out', async () => {
    authStore.getState().setUser(REGISTERED);

    await performSessionLogout({
      authApi: null,
      authStore,
      redirect,
    });

    expect(authStore.getState().user).toBeNull();
    expect(redirect).toHaveBeenCalledOnce();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AUTH_STORAGE_KEY } from '../constants';
import { authStore } from '../setup';

const SIGNED_OUT = JSON.stringify({
  state: { user: null, isAuthenticated: false },
  version: 0,
});

const NEXT_LOGIN = JSON.stringify({
  state: {
    user: {
      id: 'user-b',
      email: 'b@knowtis.local',
      name: 'B',
      avatarUrl: null,
    },
    isAuthenticated: true,
  },
  version: 0,
});

describe('a log out in another tab', () => {
  const originalLocation = window.location;
  const reload = vi.fn();
  const fetchMock = vi.fn(async () => Response.json({}));

  async function hearLogout(): Promise<void> {
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: AUTH_STORAGE_KEY,
        newValue: SIGNED_OUT,
      })
    );
    await new Promise((resolve) => setTimeout(resolve));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { reload, assign: vi.fn() },
    });
    authStore.getState().setUser({
      id: 'user-a',
      email: 'a@knowtis.local',
      name: 'A',
      avatarUrl: null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: originalLocation,
    });
    localStorage.clear();
  });

  it('reloads as the login stored after it instead of ending that session', async () => {
    localStorage.setItem(AUTH_STORAGE_KEY, NEXT_LOGIN);

    await hearLogout();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(NEXT_LOGIN);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('writes nothing when storage still reads as signed out', async () => {
    localStorage.setItem(AUTH_STORAGE_KEY, SIGNED_OUT);
    const setItem = vi.spyOn(Storage.prototype, 'setItem');

    await hearLogout();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

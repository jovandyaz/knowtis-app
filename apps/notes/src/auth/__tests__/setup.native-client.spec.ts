import { accessTokenFor } from '@/test/access-token';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { persistAnonymousMarker } from '../anonymous-identity';

const plugin = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  remove: vi.fn(),
}));

const preferences = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  remove: vi.fn(),
}));

vi.mock('capacitor-secure-storage-plugin', () => ({
  SecureStoragePlugin: plugin,
}));
vi.mock('@capacitor/preferences', () => ({ Preferences: preferences }));

const WARM_UP_TIMEOUT_MS = 60_000;

const fetchMock = vi.fn();

async function loadSetupOn(platform: 'ios' | 'android' | 'web') {
  vi.resetModules();
  vi.doMock('@capacitor/core', () => ({
    Capacitor: {
      isNativePlatform: () => platform !== 'web',
      getPlatform: () => platform,
    },
  }));
  return import('../setup');
}

function sentRequest(): {
  url: string;
  headers: Record<string, string>;
  body: unknown;
} {
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return {
    url,
    headers: init.headers as Record<string, string>,
    body: JSON.parse(init.body as string),
  };
}

describe('auth setup per platform', () => {
  beforeAll(async () => {
    await loadSetupOn('web');
  }, WARM_UP_TIMEOUT_MS);

  beforeEach(() => {
    persistAnonymousMarker('guest-1');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          accessToken: accessTokenFor('guest-1'),
          refreshToken: 'rotated-rt',
        }),
    });
    plugin.get.mockResolvedValue({ value: 'stored-rt' });
    plugin.set.mockResolvedValue({ value: true });
    preferences.get.mockResolvedValue({ value: null });
  });

  afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
    vi.doUnmock('@capacitor/core');
  });

  it('identifies the iOS app and refreshes with the token from the Keychain', async () => {
    preferences.get.mockResolvedValue({ value: '1' });
    const { authApi } = await loadSetupOn('ios');

    await authApi.refreshToken();

    const request = sentRequest();
    expect(request.url).toMatch(/\/auth\/refresh$/);
    expect(request.headers).toMatchObject({ 'Knowtis-Client': 'ios' });
    expect(request.body).toEqual({ refreshToken: 'stored-rt' });
    expect(plugin.set).toHaveBeenCalledWith({
      key: 'knowtis.refresh_token',
      value: 'rotated-rt',
    });
  });

  it('drops a Keychain token left by a previous install of the iOS app', async () => {
    plugin.remove.mockResolvedValue({ value: true });
    plugin.get.mockRejectedValue(
      new Error('Item with given key does not exist')
    );
    const { authApi } = await loadSetupOn('ios');

    await expect(authApi.refreshToken()).rejects.toMatchObject({
      status: 400,
    });

    expect(plugin.remove).toHaveBeenCalledWith({
      key: 'knowtis.refresh_token',
    });
    expect(plugin.remove.mock.invocationCallOrder[0]).toBeLessThan(
      plugin.get.mock.invocationCallOrder[0] ?? 0
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['android', 'web'] as const)(
    'keeps the cookie flow on %s',
    async (platform) => {
      const { authApi } = await loadSetupOn(platform);

      await authApi.refreshToken();

      const request = sentRequest();
      expect(request.headers).not.toHaveProperty('Knowtis-Client');
      expect(request.body).toEqual({});
      expect(plugin.get).not.toHaveBeenCalled();
      expect(plugin.set).not.toHaveBeenCalled();
      expect(preferences.get).not.toHaveBeenCalled();
    }
  );
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const plugin = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  remove: vi.fn(),
}));

vi.mock('capacitor-secure-storage-plugin', () => ({
  SecureStoragePlugin: plugin,
}));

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
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({ accessToken: 'at', refreshToken: 'rotated-rt' }),
    });
    plugin.get.mockResolvedValue({ value: 'stored-rt' });
    plugin.set.mockResolvedValue({ value: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
    vi.doUnmock('@capacitor/core');
  });

  it('identifies the iOS app and refreshes with the token from the Keychain', async () => {
    const { authApi } = await loadSetupOn('ios');

    await authApi.refreshToken();

    const request = sentRequest();
    expect(request.url).toMatch(/\/auth\/refresh$/);
    expect(request.headers).toMatchObject({ 'X-Knowtis-Client': 'ios' });
    expect(request.body).toEqual({ refreshToken: 'stored-rt' });
    expect(plugin.set).toHaveBeenCalledWith({
      key: 'knowtis.refresh_token',
      value: 'rotated-rt',
    });
  });

  it.each(['android', 'web'] as const)(
    'keeps the cookie flow on %s',
    async (platform) => {
      const { authApi } = await loadSetupOn(platform);

      await authApi.refreshToken();

      const request = sentRequest();
      expect(request.headers).not.toHaveProperty('X-Knowtis-Client');
      expect(request.body).toEqual({});
      expect(plugin.get).not.toHaveBeenCalled();
      expect(plugin.set).not.toHaveBeenCalled();
    }
  );
});

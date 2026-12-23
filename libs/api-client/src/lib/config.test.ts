import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_LOCALE } from '@knowtis/shared-util';

async function loadBaseUrl(): Promise<string> {
  const { DEFAULT_API_CONFIG } = await import('./config');
  return DEFAULT_API_CONFIG.baseUrl;
}

describe('DEFAULT_API_CONFIG', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('VITE_API_URL', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('targets VITE_API_URL', async () => {
    vi.stubEnv('VITE_API_URL', 'https://api.example.com/api/v1');

    await expect(loadBaseUrl()).resolves.toBe('https://api.example.com/api/v1');
  });

  it('falls back to the local API in development', async () => {
    vi.stubEnv('DEV', true);

    await expect(loadBaseUrl()).resolves.toBe('http://localhost:3333/api/v1');
  });

  it('refuses to load outside development without VITE_API_URL', async () => {
    vi.stubEnv('DEV', false);

    await expect(loadBaseUrl()).rejects.toThrow(
      'VITE_API_URL must be set outside development'
    );
  });

  it('asks for the default language when the browser refuses storage', async () => {
    vi.stubEnv('DEV', true);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new DOMException('Storage is unavailable', 'SecurityError');
      },
    });
    const { DEFAULT_API_CONFIG } = await import('./config');

    expect(DEFAULT_API_CONFIG.localeProvider?.()).toBe(DEFAULT_LOCALE);
  });
});

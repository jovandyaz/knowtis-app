import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { RefreshTokenVault } from '@knowtis/api-client';

import { purgeVaultOnFirstLaunch } from './first-launch-vault';

const MARKER_KEY = 'knowtis-launched';

const preferences = vi.hoisted(() => {
  const values = new Map<string, string>();
  return {
    values,
    plugin: {
      get: vi.fn(async ({ key }: { key: string }) => ({
        value: values.get(key) ?? null,
      })),
      set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
        values.set(key, value);
      }),
    },
  };
});

vi.mock('@capacitor/preferences', () => ({
  Preferences: preferences.plugin,
}));

beforeEach(() => {
  preferences.values.clear();
});

function createVault(stored: string | null = 'previous-install-rt') {
  let token = stored;
  const calls: string[] = [];
  const vault = {
    read: vi.fn(async () => {
      calls.push('read');
      return token;
    }),
    write: vi.fn(async (next: string) => {
      calls.push('write');
      token = next;
    }),
    clear: vi.fn(async () => {
      calls.push('clear');
      token = null;
    }),
  } satisfies RefreshTokenVault;
  return { vault, calls };
}

describe('purgeVaultOnFirstLaunch', () => {
  it('clears a token left by a previous install before the first read', async () => {
    const { vault, calls } = createVault();

    const token = await purgeVaultOnFirstLaunch(vault).read();

    expect(token).toBeNull();
    expect(calls).toEqual(['clear', 'read']);
    expect(preferences.values.has(MARKER_KEY)).toBe(true);
  });

  it('keeps the token once this install has launched before', async () => {
    const { vault } = createVault('current-install-rt');
    preferences.values.set(MARKER_KEY, '1');

    const token = await purgeVaultOnFirstLaunch(vault).read();

    expect(token).toBe('current-install-rt');
    expect(vault.clear).not.toHaveBeenCalled();
  });

  it('ignores what iOS keeps or clears in web storage', async () => {
    localStorage.setItem(MARKER_KEY, '1');
    const { vault } = createVault();

    await expect(purgeVaultOnFirstLaunch(vault).read()).resolves.toBeNull();

    localStorage.clear();
    await vault.write('current-install-rt');
    await expect(purgeVaultOnFirstLaunch(vault).read()).resolves.toBe(
      'current-install-rt'
    );
  });

  it('reads a marker the plugin reports as undefined as missing', async () => {
    preferences.plugin.get.mockResolvedValueOnce({
      value: undefined as unknown as null,
    });
    const { vault } = createVault();

    await expect(purgeVaultOnFirstLaunch(vault).read()).resolves.toBeNull();
  });

  it('fails the operation without clearing when the marker cannot be read', async () => {
    const failure = new Error('bridge unavailable');
    preferences.plugin.get.mockRejectedValueOnce(failure);
    const { vault } = createVault();

    await expect(purgeVaultOnFirstLaunch(vault).read()).rejects.toBe(failure);
    expect(vault.clear).not.toHaveBeenCalled();
  });

  it('clears before the first write so the new session survives', async () => {
    const { vault, calls } = createVault();
    const guarded = purgeVaultOnFirstLaunch(vault);

    await guarded.write('new-session-rt');

    expect(calls).toEqual(['clear', 'write']);
    await expect(guarded.read()).resolves.toBe('new-session-rt');
  });

  it('purges once when the first operations overlap', async () => {
    const { vault, calls } = createVault();
    const guarded = purgeVaultOnFirstLaunch(vault);

    await Promise.all([guarded.read(), guarded.write('new-session-rt')]);

    expect(vault.clear).toHaveBeenCalledTimes(1);
    expect(calls[0]).toBe('clear');
  });

  it('fails the operation and retries the purge when clearing fails', async () => {
    const { vault } = createVault();
    const failure = new Error('Keychain error -25308');
    vault.clear.mockRejectedValueOnce(failure);
    const guarded = purgeVaultOnFirstLaunch(vault);

    await expect(guarded.read()).rejects.toBe(failure);
    expect(vault.read).not.toHaveBeenCalled();
    expect(preferences.values.has(MARKER_KEY)).toBe(false);

    await expect(guarded.read()).resolves.toBeNull();
    expect(vault.clear).toHaveBeenCalledTimes(2);
    expect(preferences.values.has(MARKER_KEY)).toBe(true);
  });
});

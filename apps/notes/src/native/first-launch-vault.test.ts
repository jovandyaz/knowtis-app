import { describe, expect, it, vi } from 'vitest';

import type { RefreshTokenVault } from '@knowtis/api-client';

import { purgeVaultOnFirstLaunch } from './first-launch-vault';

const MARKER_KEY = 'knowtis-launched';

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

function createStorage(entries: Record<string, string> = {}) {
  const values = new Map(Object.entries(entries));
  return {
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      values.set(key, value);
    }),
  };
}

describe('purgeVaultOnFirstLaunch', () => {
  it('clears a token left by a previous install before the first read', async () => {
    const { vault, calls } = createVault();
    const storage = createStorage();

    const token = await purgeVaultOnFirstLaunch(vault, storage).read();

    expect(token).toBeNull();
    expect(calls).toEqual(['clear', 'read']);
    expect(storage.getItem(MARKER_KEY)).not.toBeNull();
  });

  it('keeps the token once this install has launched before', async () => {
    const { vault } = createVault('current-install-rt');
    const storage = createStorage({ [MARKER_KEY]: '1' });

    const token = await purgeVaultOnFirstLaunch(vault, storage).read();

    expect(token).toBe('current-install-rt');
    expect(vault.clear).not.toHaveBeenCalled();
  });

  it('clears before the first write so the new session survives', async () => {
    const { vault, calls } = createVault();
    const guarded = purgeVaultOnFirstLaunch(vault, createStorage());

    await guarded.write('new-session-rt');

    expect(calls).toEqual(['clear', 'write']);
    await expect(guarded.read()).resolves.toBe('new-session-rt');
  });

  it('purges once when the first operations overlap', async () => {
    const { vault, calls } = createVault();
    const guarded = purgeVaultOnFirstLaunch(vault, createStorage());

    await Promise.all([guarded.read(), guarded.write('new-session-rt')]);

    expect(vault.clear).toHaveBeenCalledTimes(1);
    expect(calls[0]).toBe('clear');
  });

  it('fails the operation and retries the purge when clearing fails', async () => {
    const { vault } = createVault();
    const failure = new Error('Keychain error -25308');
    vault.clear.mockRejectedValueOnce(failure);
    const storage = createStorage();
    const guarded = purgeVaultOnFirstLaunch(vault, storage);

    await expect(guarded.read()).rejects.toBe(failure);
    expect(vault.read).not.toHaveBeenCalled();
    expect(storage.getItem(MARKER_KEY)).toBeNull();

    await expect(guarded.read()).resolves.toBeNull();
    expect(vault.clear).toHaveBeenCalledTimes(2);
    expect(storage.getItem(MARKER_KEY)).not.toBeNull();
  });
});

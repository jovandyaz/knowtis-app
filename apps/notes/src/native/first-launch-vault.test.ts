import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  requestSignOut,
  settleSignOut,
  type RefreshTokenVault,
} from '@knowtis/api-client';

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
      remove: vi.fn(async ({ key }: { key: string }) => {
        values.delete(key);
      }),
    },
  };
});

vi.mock('@capacitor/preferences', () => ({
  Preferences: preferences.plugin,
}));

beforeEach(() => {
  preferences.values.clear();
  settleSignOut();
});

afterEach(() => {
  vi.restoreAllMocks();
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

  it('fails the operation without clearing when the marker cannot be read, and reads it again next time', async () => {
    const failure = new Error('bridge unavailable');
    preferences.plugin.get.mockRejectedValueOnce(failure);
    preferences.values.set(MARKER_KEY, '1');
    const { vault } = createVault('current-install-rt');
    const guarded = purgeVaultOnFirstLaunch(vault);

    await expect(guarded.read()).rejects.toBe(failure);
    await expect(guarded.read()).resolves.toBe('current-install-rt');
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

  it('hands out no token it could not purge, and tries again', async () => {
    const { vault } = createVault();
    vault.clear.mockRejectedValueOnce(new Error('Keychain error -25308'));
    const guarded = purgeVaultOnFirstLaunch(vault);

    await expect(guarded.read()).resolves.toBeNull();
    expect(vault.read).not.toHaveBeenCalled();
    expect(preferences.values.has(MARKER_KEY)).toBe(false);

    await expect(guarded.read()).resolves.toBeNull();
    expect(vault.clear).toHaveBeenCalledTimes(2);
    expect(preferences.values.has(MARKER_KEY)).toBe(true);
  });
});

describe('clearing a vault the Keychain refuses to clear', () => {
  const failure = new Error('Keychain error -25308');

  beforeEach(() => {
    preferences.values.set(MARKER_KEY, '1');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('keeps this install known once the token is gone', async () => {
    const { vault, calls } = createVault('signed-out-rt');
    const guarded = purgeVaultOnFirstLaunch(vault);

    await guarded.clear();
    await guarded.write('new-session-rt');

    expect(calls).toEqual(['clear', 'write']);
    await expect(purgeVaultOnFirstLaunch(vault).read()).resolves.toBe(
      'new-session-rt'
    );
  });

  it('purges the token before the next read of this process', async () => {
    const { vault } = createVault('signed-out-rt');
    const guarded = purgeVaultOnFirstLaunch(vault);
    await guarded.read();
    vault.clear.mockRejectedValueOnce(failure);

    await guarded.clear();

    expect(console.warn).toHaveBeenCalledWith(expect.any(String), failure);
    await expect(guarded.read()).resolves.toBeNull();
  });

  it('purges the token before the first read after a relaunch', async () => {
    const { vault } = createVault('signed-out-rt');
    vault.clear.mockRejectedValueOnce(failure);

    await purgeVaultOnFirstLaunch(vault).clear();

    await expect(purgeVaultOnFirstLaunch(vault).read()).resolves.toBeNull();
  });

  it('purges the token when the app died before deleting it', async () => {
    const { vault } = createVault('signed-out-rt');
    vault.clear.mockReturnValueOnce(new Promise(() => undefined));
    void purgeVaultOnFirstLaunch(vault).clear();
    await vi.waitFor(() => expect(vault.clear).toHaveBeenCalledOnce());

    await expect(purgeVaultOnFirstLaunch(vault).read()).resolves.toBeNull();
  });

  it.each([
    ['once', 'mockRejectedValueOnce'],
    ['every time', 'mockRejectedValue'],
  ] as const)(
    'keeps the token of the next session when the Keychain refuses %s',
    async (_label, refuse) => {
      const { vault } = createVault('signed-out-rt');
      vault.clear[refuse](failure);
      const guarded = purgeVaultOnFirstLaunch(vault);
      await guarded.clear();
      await expect(guarded.read()).resolves.toBeNull();

      await guarded.write('new-session-rt');

      await expect(guarded.read()).resolves.toBe('new-session-rt');
      await expect(purgeVaultOnFirstLaunch(vault).read()).resolves.toBe(
        'new-session-rt'
      );
    }
  );

  it('keeps the signed-out token out of reach when the next one cannot be stored', async () => {
    const { vault } = createVault('signed-out-rt');
    vault.clear.mockRejectedValue(failure);
    const guarded = purgeVaultOnFirstLaunch(vault);
    await guarded.clear();
    vault.write.mockRejectedValueOnce(failure);

    await expect(guarded.write('new-session-rt')).rejects.toBe(failure);

    await expect(guarded.read()).resolves.toBeNull();
    await expect(purgeVaultOnFirstLaunch(vault).read()).resolves.toBeNull();
  });

  it('hands out no token to a read that overlaps the failed clear', async () => {
    const { vault } = createVault('signed-out-rt');
    const guarded = purgeVaultOnFirstLaunch(vault);
    vault.clear.mockRejectedValueOnce(failure);

    const clearing = guarded.clear();
    const reading = guarded.read();

    await clearing;
    await expect(reading).resolves.toBeNull();
    await expect(guarded.read()).resolves.toBeNull();
  });

  it('still deletes the token when the marker cannot be removed', async () => {
    const bridge = new Error('bridge unavailable');
    preferences.plugin.remove.mockRejectedValueOnce(bridge);
    const { vault } = createVault('signed-out-rt');

    await purgeVaultOnFirstLaunch(vault).clear();

    expect(console.warn).toHaveBeenCalledWith(expect.any(String), bridge);
    await expect(vault.read()).resolves.toBeNull();
  });

  it('reports both failures when neither the marker nor the token goes', async () => {
    const bridge = new Error('bridge unavailable');
    preferences.plugin.remove.mockRejectedValueOnce(bridge);
    const { vault } = createVault('signed-out-rt');
    vault.clear.mockRejectedValueOnce(failure);

    await expect(purgeVaultOnFirstLaunch(vault).clear()).rejects.toThrow(
      'Neither the launch marker nor the token could be removed'
    );

    expect(console.warn).toHaveBeenCalledWith(expect.any(String), bridge);
    expect(console.warn).toHaveBeenCalledWith(expect.any(String), failure);
  });
});

describe('a sign-out requested before the app died', () => {
  beforeEach(() => {
    preferences.values.set(MARKER_KEY, '1');
    requestSignOut();
  });

  it('purges the token at the first read', async () => {
    const { vault, calls } = createVault('signed-out-rt');

    await expect(purgeVaultOnFirstLaunch(vault).read()).resolves.toBeNull();

    expect(calls).toEqual(['clear', 'read']);
  });

  it('hands out no token while the Keychain refuses to delete it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { vault } = createVault('signed-out-rt');
    vault.clear.mockRejectedValue(new Error('Keychain error -25308'));
    const guarded = purgeVaultOnFirstLaunch(vault);

    await expect(guarded.read()).resolves.toBeNull();
    await expect(guarded.read()).resolves.toBeNull();
    expect(vault.read).not.toHaveBeenCalled();

    await guarded.write('new-session-rt');
    settleSignOut();
    await expect(guarded.read()).resolves.toBe('new-session-rt');
  });

  it('leaves the token to the logout of the process that asked for it', async () => {
    settleSignOut();
    const { vault } = createVault('current-rt');
    const guarded = purgeVaultOnFirstLaunch(vault);
    await guarded.read();

    requestSignOut();

    await expect(guarded.read()).resolves.toBe('current-rt');
  });
});

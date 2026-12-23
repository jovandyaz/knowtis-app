import { afterEach, describe, expect, it, vi } from 'vitest';

import { createKeychainRefreshTokenVault } from './keychain-refresh-token-vault';

const plugin = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  remove: vi.fn(),
}));

vi.mock('capacitor-secure-storage-plugin', () => ({
  SecureStoragePlugin: plugin,
}));

const KEY = 'knowtis.refresh_token';
const missingItem = () => new Error('Item with given key does not exist');
const lockedKeychain = () =>
  Object.assign(
    new Error('Keychain error -25308: User interaction is not allowed.'),
    {
      code: '-25308',
    }
  );

afterEach(() => {
  vi.resetAllMocks();
});

describe('createKeychainRefreshTokenVault', () => {
  it('reads the stored refresh token', async () => {
    plugin.get.mockResolvedValue({ value: 'stored-rt' });

    await expect(createKeychainRefreshTokenVault().read()).resolves.toBe(
      'stored-rt'
    );
    expect(plugin.get).toHaveBeenCalledWith({ key: KEY });
  });

  it('reads null when the Keychain holds no refresh token', async () => {
    plugin.get.mockRejectedValue(missingItem());

    await expect(createKeychainRefreshTokenVault().read()).resolves.toBeNull();
  });

  it('rethrows any other Keychain failure instead of reporting no token', async () => {
    const failure = lockedKeychain();
    plugin.get.mockRejectedValue(failure);

    await expect(createKeychainRefreshTokenVault().read()).rejects.toBe(
      failure
    );
  });

  it('writes the refresh token under its key', async () => {
    plugin.set.mockResolvedValue({ value: true });

    await createKeychainRefreshTokenVault().write('rotated-rt');

    expect(plugin.set).toHaveBeenCalledWith({ key: KEY, value: 'rotated-rt' });
  });

  it('clears the refresh token', async () => {
    plugin.remove.mockResolvedValue({ value: true });

    await createKeychainRefreshTokenVault().clear();

    expect(plugin.remove).toHaveBeenCalledWith({ key: KEY });
  });

  it('clears without error when there is nothing to remove', async () => {
    plugin.remove.mockRejectedValue(missingItem());

    await expect(
      createKeychainRefreshTokenVault().clear()
    ).resolves.toBeUndefined();
  });

  it('rethrows any other failure to clear', async () => {
    const failure = lockedKeychain();
    plugin.remove.mockRejectedValue(failure);

    await expect(createKeychainRefreshTokenVault().clear()).rejects.toBe(
      failure
    );
  });
});

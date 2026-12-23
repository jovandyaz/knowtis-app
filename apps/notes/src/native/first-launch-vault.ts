import type { RefreshTokenVault } from '@knowtis/api-client';

const LAUNCH_MARKER_KEY = 'knowtis-launched';

type LaunchMarkerStorage = Pick<Storage, 'getItem' | 'setItem'>;

async function clearIfFirstLaunch(
  vault: RefreshTokenVault,
  storage: LaunchMarkerStorage
): Promise<void> {
  if (storage.getItem(LAUNCH_MARKER_KEY) !== null) {
    return;
  }
  await vault.clear();
  storage.setItem(LAUNCH_MARKER_KEY, '1');
}

/**
 * Keychain items outlive an app uninstall while web storage does not, so a
 * missing marker means a fresh install whose Keychain may still hold the
 * previous install's refresh token.
 */
export function purgeVaultOnFirstLaunch(
  vault: RefreshTokenVault,
  storage: LaunchMarkerStorage
): RefreshTokenVault {
  let purge: Promise<void> | undefined;

  function purged(): Promise<void> {
    purge ??= clearIfFirstLaunch(vault, storage).catch((error: unknown) => {
      purge = undefined;
      throw error;
    });
    return purge;
  }

  return {
    async read() {
      await purged();
      return vault.read();
    },
    async write(token) {
      await purged();
      await vault.write(token);
    },
    async clear() {
      await purged();
      await vault.clear();
    },
  };
}

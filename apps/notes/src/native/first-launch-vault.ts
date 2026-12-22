import { Preferences } from '@capacitor/preferences';

import type { RefreshTokenVault } from '@knowtis/api-client';

const LAUNCH_MARKER_KEY = 'knowtis-launched';

async function clearIfFirstLaunch(vault: RefreshTokenVault): Promise<void> {
  const { value } = await Preferences.get({ key: LAUNCH_MARKER_KEY });
  if (value) {
    return;
  }
  await vault.clear();
  await Preferences.set({ key: LAUNCH_MARKER_KEY, value: '1' });
}

/**
 * Keychain items outlive an app uninstall while `UserDefaults` does not, so a
 * missing marker means a fresh install whose Keychain may still hold the
 * previous install's refresh token. The marker cannot live in web storage: iOS
 * may clear it, and that would delete the token of a live session.
 */
export function purgeVaultOnFirstLaunch(
  vault: RefreshTokenVault
): RefreshTokenVault {
  let purge: Promise<void> | undefined;

  function purged(): Promise<void> {
    purge ??= clearIfFirstLaunch(vault).catch((error: unknown) => {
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

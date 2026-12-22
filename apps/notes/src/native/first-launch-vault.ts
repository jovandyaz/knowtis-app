import { Preferences } from '@capacitor/preferences';

import type { RefreshTokenVault } from '@knowtis/api-client';

const LAUNCH_MARKER_KEY = 'knowtis-launched';

async function clearAndMark(vault: RefreshTokenVault): Promise<void> {
  await vault.clear();
  await Preferences.set({ key: LAUNCH_MARKER_KEY, value: '1' });
}

async function clearIfUnmarked(vault: RefreshTokenVault): Promise<void> {
  const { value } = await Preferences.get({ key: LAUNCH_MARKER_KEY });
  if (!value) {
    await clearAndMark(vault);
  }
}

async function unmarkAndClear(vault: RefreshTokenVault): Promise<void> {
  try {
    await Preferences.remove({ key: LAUNCH_MARKER_KEY });
  } catch (error) {
    console.warn('[FirstLaunchVault] Launch marker not removed:', error);
  }
  await clearAndMark(vault);
}

/**
 * Without the marker, whatever the Keychain holds is purged before it is used.
 * It is missing on a fresh install, because Keychain items outlive an uninstall
 * while `UserDefaults` does not, and after a `clear` that did not finish, so a
 * signed-out token the Keychain failed to delete never opens a session again.
 * The marker cannot live in web storage: iOS may clear it, and that would delete
 * the token of a live session.
 */
export function purgeVaultOnFirstLaunch(
  vault: RefreshTokenVault
): RefreshTokenVault {
  let purge: Promise<void> | undefined;

  function track(clearing: Promise<void>): Promise<void> {
    purge = clearing.catch((error: unknown) => {
      purge = undefined;
      throw error;
    });
    return purge;
  }

  function purged(): Promise<void> {
    return purge ?? track(clearIfUnmarked(vault));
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
    clear() {
      return track(unmarkAndClear(vault));
    },
  };
}

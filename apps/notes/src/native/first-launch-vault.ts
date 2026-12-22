import { Preferences } from '@capacitor/preferences';

import type { RefreshTokenVault } from '@knowtis/api-client';

const LAUNCH_MARKER_KEY = 'knowtis-launched';

function setMarker(): Promise<void> {
  return Preferences.set({ key: LAUNCH_MARKER_KEY, value: '1' });
}

async function removeMarker(): Promise<boolean> {
  try {
    await Preferences.remove({ key: LAUNCH_MARKER_KEY });
    return true;
  } catch (error) {
    console.warn('[FirstLaunchVault] Launch marker not removed:', error);
    return false;
  }
}

async function purge(vault: RefreshTokenVault): Promise<boolean> {
  try {
    await vault.clear();
  } catch (error) {
    console.warn('[FirstLaunchVault] The Keychain kept an old token:', error);
    return false;
  }
  await setMarker();
  return true;
}

async function purgeUnlessMarked(vault: RefreshTokenVault): Promise<boolean> {
  const { value } = await Preferences.get({ key: LAUNCH_MARKER_KEY });
  return value ? true : purge(vault);
}

async function unmarkAndPurge(vault: RefreshTokenVault): Promise<boolean> {
  const unmarked = await removeMarker();
  const purged = await purge(vault);
  if (!unmarked && !purged) {
    throw new Error('Neither the launch marker nor the token could be removed');
  }
  return purged;
}

/**
 * Without the marker, the Keychain may hold a token that is not this install's
 * session, so no read returns it: a previous install's, because Keychain items
 * outlive an uninstall while `UserDefaults` does not, or a signed-out one the
 * Keychain failed to delete. A write replaces that token and marks the new one.
 * The marker cannot live in web storage: iOS may clear it, and that would lock
 * out the token of a live session.
 */
export function purgeVaultOnFirstLaunch(
  vault: RefreshTokenVault
): RefreshTokenVault {
  let settled: Promise<boolean> | undefined;

  function settle(work: Promise<boolean>): Promise<boolean> {
    const forget = () => {
      if (settled === work) {
        settled = undefined;
      }
    };
    settled = work;
    work.then((isOurs) => {
      if (!isOurs) {
        forget();
      }
    }, forget);
    return work;
  }

  function holdsOurToken(): Promise<boolean> {
    return settled ?? settle(purgeUnlessMarked(vault));
  }

  return {
    async read() {
      return (await holdsOurToken()) ? vault.read() : null;
    },
    async write(token) {
      const isMarked = await holdsOurToken();
      await vault.write(token);
      if (!isMarked) {
        await setMarker();
      }
    },
    async clear() {
      await settle(unmarkAndPurge(vault));
    },
  };
}

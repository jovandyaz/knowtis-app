import { SecureStoragePlugin } from 'capacitor-secure-storage-plugin';

import type { RefreshTokenVault } from '@knowtis/api-client';

const REFRESH_TOKEN_KEY = 'knowtis.refresh_token';

// The plugin rejects a missing key with this message and every other Keychain
// failure (a device locked since reboot, say) with an OSStatus, so only this
// one may read as "no token" without signing the user out.
const MISSING_ITEM_MESSAGE = 'Item with given key does not exist';

function isMissingItem(error: unknown): boolean {
  return error instanceof Error && error.message === MISSING_ITEM_MESSAGE;
}

export function createKeychainRefreshTokenVault(): RefreshTokenVault {
  return {
    async read() {
      try {
        const { value } = await SecureStoragePlugin.get({
          key: REFRESH_TOKEN_KEY,
        });
        return value;
      } catch (error) {
        if (isMissingItem(error)) {
          return null;
        }
        throw error;
      }
    },

    async write(token) {
      await SecureStoragePlugin.set({ key: REFRESH_TOKEN_KEY, value: token });
    },

    async clear() {
      try {
        await SecureStoragePlugin.remove({ key: REFRESH_TOKEN_KEY });
      } catch (error) {
        if (!isMissingItem(error)) {
          throw error;
        }
      }
    },
  };
}

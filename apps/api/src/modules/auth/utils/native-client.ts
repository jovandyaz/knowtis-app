export type NativePlatform = 'ios' | 'android';

export const NATIVE_CLIENT_HEADER = 'x-knowtis-client';

export const NATIVE_ORIGINS: Readonly<Record<NativePlatform, string>> = {
  ios: 'capacitor://localhost',
  android: 'https://localhost',
};

function isNativePlatform(value: string): value is NativePlatform {
  return Object.hasOwn(NATIVE_ORIGINS, value);
}

/**
 * Names the native app a request comes from, or null for every other caller.
 * The header alone is forgeable by any page, so the browser-set `Origin` must
 * also be that platform's WebView origin before the refresh token may leave
 * its HttpOnly cookie.
 */
export function resolveNativePlatform(
  origin: string | undefined,
  clientHeader: string | undefined
): NativePlatform | null {
  if (!origin || !clientHeader || !isNativePlatform(clientHeader)) {
    return null;
  }
  return NATIVE_ORIGINS[clientHeader] === origin ? clientHeader : null;
}

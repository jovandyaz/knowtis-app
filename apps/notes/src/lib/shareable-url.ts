import { isNativeApp } from '@/native/platform';

import { FIRST_PARTY_ORIGIN } from './analytics/constants';

export function shareableUrl(path: string): string {
  const origin = isNativeApp() ? FIRST_PARTY_ORIGIN : window.location.origin;
  return `${origin}${path}`;
}

import type { AuthUserProfile } from '@jovandyaz/auth-react';

import { safeLocalStorage } from '@knowtis/shared-util';

import { ANON_STORAGE_KEY } from './constants';

interface StoredAnonymousMarker {
  userId: string;
  expiresAt: number;
  legacyAccessToken?: string;
}

const ANON_MARKER_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function guestProfile(userId: string, name = ''): AuthUserProfile {
  return { id: userId, email: '', name, avatarUrl: null, isAnonymous: true };
}

export function persistAnonymousMarker(userId: string): void {
  safeLocalStorage.setItem(
    ANON_STORAGE_KEY,
    JSON.stringify({ userId, expiresAt: Date.now() + ANON_MARKER_TTL_MS })
  );
}

export function readStoredMarker(): StoredAnonymousMarker | null {
  const stored = safeLocalStorage.getItem(ANON_STORAGE_KEY);
  if (!stored) {
    return null;
  }
  let parsed: Partial<StoredAnonymousMarker> & { accessToken?: unknown };
  try {
    parsed = JSON.parse(stored) as Partial<StoredAnonymousMarker> & {
      accessToken?: unknown;
    };
  } catch (error) {
    console.warn('[AnonymousSession] Failed to parse stored session', error);
    safeLocalStorage.removeItem(ANON_STORAGE_KEY);
    return null;
  }
  if (
    typeof parsed.userId !== 'string' ||
    typeof parsed.expiresAt !== 'number' ||
    parsed.expiresAt < Date.now()
  ) {
    safeLocalStorage.removeItem(ANON_STORAGE_KEY);
    return null;
  }
  return {
    userId: parsed.userId,
    expiresAt: parsed.expiresAt,
    ...(typeof parsed.accessToken === 'string' &&
      parsed.accessToken && { legacyAccessToken: parsed.accessToken }),
  };
}

export function getAnonymousUserId(): string | null {
  const stored = safeLocalStorage.getItem(ANON_STORAGE_KEY);
  if (!stored) {
    return null;
  }
  try {
    const parsed = JSON.parse(stored) as Partial<StoredAnonymousMarker>;
    if (
      typeof parsed.userId !== 'string' ||
      typeof parsed.expiresAt !== 'number' ||
      parsed.expiresAt < Date.now()
    ) {
      return null;
    }
    return parsed.userId;
  } catch (error) {
    console.warn('[AnonymousSession] Failed to parse stored session', error);
    return null;
  }
}

export function clearAnonymousSession(): void {
  safeLocalStorage.removeItem(ANON_STORAGE_KEY);
}

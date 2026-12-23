function readClaims(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) {
      return null;
    }

    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const payload: unknown = JSON.parse(new TextDecoder().decode(bytes));

    return typeof payload === 'object' && payload !== null
      ? { ...payload }
      : null;
  } catch {
    return null;
  }
}

export function parseTokenExpiry(token: string): number | null {
  const exp = readClaims(token)?.['exp'];
  return typeof exp === 'number' ? exp * 1000 : null;
}

/** Read, not verified: only the API can tell whether the token is genuine. */
export function parseTokenSubject(token: string): string | null {
  const sub = readClaims(token)?.['sub'];
  return typeof sub === 'string' ? sub : null;
}

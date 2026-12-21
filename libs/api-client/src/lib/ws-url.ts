/**
 * Derives the WebSocket-capable base URL from an HTTP API URL by stripping a
 * trailing `/api` or `/api/vN` segment plus any trailing slashes. Anchored to
 * the end of the URL so hosts or mid-path segments containing "api" are never
 * corrupted.
 */
export function deriveWsBaseUrl(apiUrl: string): string {
  return apiUrl.replace(/\/api(?:\/v\d+)?\/?$/, '').replace(/\/+$/, '');
}

export function resolveWsBaseUrl(): string {
  const wsUrl = import.meta.env['VITE_WS_URL'] as string | undefined;
  if (wsUrl) {
    return wsUrl.replace(/\/+$/, '');
  }
  const apiUrl = import.meta.env['VITE_API_URL'] as string | undefined;
  if (apiUrl) {
    return deriveWsBaseUrl(apiUrl);
  }
  if (import.meta.env.DEV) {
    return 'http://localhost:3333';
  }
  throw new Error(
    'VITE_WS_URL or VITE_API_URL must be set outside development'
  );
}

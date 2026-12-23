import { ROUTES } from '@/config';

/**
 * Navigates to login with a full page reload — required (not an SPA nav) to clear
 * the in-memory copilot/AI stores and agent socket so the prior account can't leak.
 * It replaces the current page because Back could restore that one from the
 * browser's cache, with the account and its access token still in memory.
 */
export function redirectToLoginWithReload(): void {
  window.location.replace(ROUTES.LOGIN);
}

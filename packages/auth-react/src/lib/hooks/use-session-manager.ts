import { useEffect, useRef } from 'react';

import {
  useAuthApi,
  useAuthStore,
  useTokenStorage,
} from '../provider/auth-provider';
import type { TokenStorage } from '../storage/token-storage';
import type { AuthStoreInstance } from '../store/auth.store';
import type { AuthState } from '../store/auth.store.types';
import type { AuthApiAdapter } from '../types';

const DEFAULT_REFRESH_MARGIN_MS = 60_000;

interface UseSessionManagerOptions {
  refreshMarginMs?: number;
  /**
   * Decides whether a failed refresh ends the session. Return false for
   * failures that may succeed later (server down, network, throttling) so the
   * session survives and the next refresh attempt can recover it. Defaults to
   * treating every failure as terminal.
   */
  isTerminalRefreshFailure?: (error: unknown) => boolean;
}

function selectRegisteredUserId({
  isAuthenticated,
  user,
}: AuthState): string | null {
  return isAuthenticated && user && !user.isAnonymous ? user.id : null;
}

/**
 * Rejects only while the session it refreshes is still the current one: once
 * the user changed or a new token arrived, a late failure says nothing about
 * the session that replaced it.
 */
async function refreshCurrentSession(
  api: AuthApiAdapter,
  store: AuthStoreInstance,
  tokenStorage: TokenStorage
): Promise<void> {
  const token = tokenStorage.getAccessToken();
  const userId = selectRegisteredUserId(store.getState());
  let userChanged = false;
  const unsubscribe = store.subscribe((state) => {
    userChanged ||= selectRegisteredUserId(state) !== userId;
  });

  try {
    await api.refreshToken();
  } catch (error) {
    const latestToken = tokenStorage.getAccessToken();
    const receivedNewToken = latestToken !== null && latestToken !== token;
    if (!userChanged && !receivedNewToken) {
      throw error;
    }
  } finally {
    unsubscribe();
  }
}

/**
 * Manages session lifecycle: bootstrap validation, proactive token refresh,
 * and visibility-change resume. Must be rendered inside AuthProvider.
 */
export function useSessionManager(
  options: UseSessionManagerOptions = {}
): void {
  const api = useAuthApi();
  const store = useAuthStore();
  const tokenStorage = useTokenStorage();
  const {
    refreshMarginMs = DEFAULT_REFRESH_MARGIN_MS,
    isTerminalRefreshFailure = () => true,
  } = options;
  const registeredUserId = store(selectRegisteredUserId);

  const refreshMarginRef = useRef(refreshMarginMs);
  const isTerminalRef = useRef(isTerminalRefreshFailure);
  const apiRef = useRef(api);
  const storeRef = useRef(store);
  const tokenStorageRef = useRef(tokenStorage);

  useEffect(() => {
    refreshMarginRef.current = refreshMarginMs;
    isTerminalRef.current = isTerminalRefreshFailure;
    apiRef.current = api;
    storeRef.current = store;
    tokenStorageRef.current = tokenStorage;
  });

  // Anonymous sessions are deliberately left out of every refresh path below.
  // They hold the same short-lived access token and refresh cookie as
  // registered users, but this hook's only answer to a failed refresh is
  // logout(), which is the wrong recovery for a throwaway identity. Hosts
  // refresh anonymous sessions on demand when a request is rejected, or mint
  // a new identity, so an idle anonymous session is simply allowed to expire.

  // --- Bootstrap validation ---
  // On mount, if store says authenticated but no in-memory token, try silent refresh.
  useEffect(() => {
    const { isAuthenticated, user, setLoading, logout } =
      storeRef.current.getState();

    if (!isAuthenticated) {
      setLoading(false);
      return;
    }

    if (user?.isAnonymous) {
      setLoading(false);
      return;
    }

    if (tokenStorageRef.current.hasTokens()) {
      setLoading(false);
      return;
    }

    let cancelled = false;

    refreshCurrentSession(
      apiRef.current,
      storeRef.current,
      tokenStorageRef.current
    )
      .then(() => {
        // A store write persists the whole state, so a needless one could
        // overwrite the login another tab stored meanwhile.
        if (!cancelled && storeRef.current.getState().isLoading) {
          setLoading(false);
        }
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        if (isTerminalRef.current(error)) {
          logout();
        } else {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  // --- Proactive refresh timer ---
  useEffect(() => {
    if (!registeredUserId) {
      return;
    }

    function scheduleRefresh(): ReturnType<typeof setTimeout> | null {
      const expiresAt = tokenStorage.getExpiresAt();
      if (!expiresAt) {
        return null;
      }

      const delay = Math.max(
        expiresAt - refreshMarginRef.current - Date.now(),
        0
      );

      return setTimeout(() => {
        refreshCurrentSession(api, store, tokenStorage).catch(
          (error: unknown) => {
            if (isTerminalRef.current(error)) {
              store.getState().logout();
            }
          }
        );
      }, delay);
    }

    let timerId = scheduleRefresh();

    const unsubscribe = tokenStorage.subscribe(() => {
      if (timerId) {
        clearTimeout(timerId);
      }
      timerId = scheduleRefresh();
    });

    return () => {
      if (timerId) {
        clearTimeout(timerId);
      }
      unsubscribe();
    };
  }, [api, tokenStorage, store, registeredUserId]);

  // --- Visibility change handler ---
  useEffect(() => {
    if (!registeredUserId) {
      return;
    }

    function handleVisibilityChange(): void {
      if (document.visibilityState !== 'visible') {
        return;
      }

      const expiresAt = tokenStorage.getExpiresAt();
      const tokenMissing = !tokenStorage.hasTokens();
      const tokenExpiringSoon =
        expiresAt !== null && expiresAt - Date.now() < refreshMarginRef.current;

      if (tokenMissing || tokenExpiringSoon) {
        refreshCurrentSession(api, store, tokenStorage).catch(
          (error: unknown) => {
            if (isTerminalRef.current(error)) {
              store.getState().logout();
            }
          }
        );
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [api, store, tokenStorage, registeredUserId]);
}

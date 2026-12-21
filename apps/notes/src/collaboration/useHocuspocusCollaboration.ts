import { useEffect, useRef, useState } from 'react';

import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
  WebSocketStatus,
  type onAuthenticatedParameters,
  type onStatusParameters,
} from '@hocuspocus/provider';
import { Awareness } from 'y-protocols/awareness';
import type * as Y from 'yjs';

import {
  createTokenRefreshPolicy,
  deriveWsBaseUrl,
  type RefreshOutcome,
} from '@knowtis/api-client';
import type { CollaborativeUser } from '@knowtis/crdt';
import {
  COLLABORATION_CLOSE_REASON,
  HANDSHAKE_FAILURE,
} from '@knowtis/shared-types';
import { logger } from '@knowtis/shared-util';

import { needsRefreshOnResume, onAppResume } from '../native/use-app-resume';
import { getCollaborationToken } from './token-provider';

export type CollaborationStatus =
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'authenticationFailed'
  | 'accessDenied';

/**
 * Handshake verdicts about the note itself. Refreshing cannot change them, and
 * reconnecting re-asks a question whose answer is already final.
 */
const TERMINAL_HANDSHAKE_DENIALS: ReadonlySet<string> = new Set([
  HANDSHAKE_FAILURE.FORBIDDEN,
  HANDSHAKE_FAILURE.NOTE_NOT_FOUND,
]);

interface UseHocuspocusCollaborationOptions {
  noteId: string;
  /** The signed-in user the connection authenticates as: another user gets a new connection, no user gets none. */
  userId: string | undefined;
  yDoc: Y.Doc;
  /** Who the local user appears as to collaborators on every connection. */
  user: Pick<CollaborativeUser, 'name' | 'color'>;
  serverUrl: string;
  enabled?: boolean;
  shareToken?: string | undefined;
  onEditDenied?: (() => void) | undefined;
  onAccessChanged?: (() => void) | undefined;
  /** Must resolve `refreshed` only after the new token is synchronously
   *  observable via `getCollaborationToken()`'s storage. Only `rejected` ends
   *  the session; `unavailable` leaves the retry to the next reconnect. */
  onAuthRefresh?: (() => Promise<RefreshOutcome>) | undefined;
  /** Fired once after `onAuthRefresh` reports the credential is dead. */
  onSessionExpired?: (() => void) | undefined;
}

interface UseHocuspocusCollaborationReturn {
  status: CollaborationStatus;
  isConnected: boolean;
  isSynced: boolean;
  readOnly: boolean;
  /** The open connection's presence, `null` without one. Each connection owns
   *  a fresh instance because tearing a provider down destroys its awareness. */
  awareness: Awareness | null;
}

function mapStatus(status: WebSocketStatus): CollaborationStatus {
  switch (status) {
    case WebSocketStatus.Connecting:
      return 'connecting';
    case WebSocketStatus.Connected:
      return 'connected';
    case WebSocketStatus.Disconnected:
      return 'disconnected';
    default:
      // Throwing inside a provider callback would crash the connection.
      logger.warn(`Unhandled WebSocketStatus: ${String(status)}`, {
        context: 'useHocuspocusCollaboration',
      });
      return 'disconnected';
  }
}

// Peers keep a client's awareness clock after it leaves and every connection
// reuses the doc's clientID, so a fresh clock at 0 would be ignored by them.
const lastPresenceClocks = new WeakMap<Y.Doc, number>();

function createConnectionAwareness(
  yDoc: Y.Doc,
  user: Pick<CollaborativeUser, 'name' | 'color'>
): Awareness {
  const awareness = new Awareness(yDoc);
  const clock = lastPresenceClocks.get(yDoc);
  if (clock !== undefined) {
    awareness.meta.set(awareness.clientID, { clock, lastUpdated: Date.now() });
  }
  awareness.setLocalStateField('user', user);
  return awareness;
}

function buildUrl(serverUrl: string, shareToken: string | undefined): string {
  if (!shareToken) {
    return serverUrl;
  }
  const separator = serverUrl.includes('?') ? '&' : '?';
  return `${serverUrl}${separator}shareToken=${encodeURIComponent(shareToken)}`;
}

/** Wraps `HocuspocusProvider` v4. Token is re-read from `TokenStorage` on every
 *  (re)connect via `getCollaborationToken`. */
export function useHocuspocusCollaboration({
  noteId,
  userId,
  yDoc,
  user,
  serverUrl,
  enabled = true,
  shareToken,
  onEditDenied,
  onAccessChanged,
  onAuthRefresh,
  onSessionExpired,
}: UseHocuspocusCollaborationOptions): UseHocuspocusCollaborationReturn {
  const [status, setStatus] = useState<CollaborationStatus>('connecting');
  const [isSynced, setIsSynced] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [awareness, setAwareness] = useState<Awareness | null>(null);
  const { name: userName, color: userColor } = user;
  const onEditDeniedRef = useRef(onEditDenied);
  const onAccessChangedRef = useRef(onAccessChanged);
  useEffect(() => {
    onAccessChangedRef.current = onAccessChanged;
  }, [onAccessChanged]);
  const onAuthRefreshRef = useRef(onAuthRefresh);
  const onSessionExpiredRef = useRef(onSessionExpired);

  useEffect(() => {
    onEditDeniedRef.current = onEditDenied;
  }, [onEditDenied]);

  useEffect(() => {
    onAuthRefreshRef.current = onAuthRefresh;
  }, [onAuthRefresh]);

  useEffect(() => {
    onSessionExpiredRef.current = onSessionExpired;
  }, [onSessionExpired]);

  useEffect(() => {
    if (!enabled || !noteId || userId === undefined) {
      return;
    }

    const url = buildUrl(serverUrl, shareToken);

    let disposed = false;
    let halted = false;
    let pendingRecovery = false;
    let recoveryAttempts = 0;
    let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
    let credentialRefresh: Promise<RefreshOutcome> | null = null;
    let recoveryHeld = false;
    const authPolicy = createTokenRefreshPolicy();

    const pauseEditing = () => {
      setReadOnly(true);
      setIsSynced(false);
    };
    const clearRecovery = () => {
      clearTimeout(recoveryTimer);
      recoveryTimer = undefined;
      pendingRecovery = false;
    };
    const scheduleRecovery = (delayMs = 0) => {
      if (disposed || halted || pendingRecovery || recoveryTimer) {
        return;
      }
      if (recoveryAttempts >= 3) {
        halted = true;
        pauseEditing();
        setStatus('disconnected');
        provider.configuration.websocketProvider.disconnect();
        return;
      }
      recoveryTimer = setTimeout(() => {
        recoveryTimer = undefined;
        if (disposed || halted) {
          return;
        }
        if (credentialRefresh) {
          recoveryHeld = true;
          return;
        }
        recoveryHeld = false;
        pendingRecovery = true;
        recoveryAttempts++;
        setStatus('connecting');
        recoveryTimer = setTimeout(() => {
          clearRecovery();
          scheduleRecovery(500 * 2 ** recoveryAttempts);
        }, 2000);
        const transport = provider.configuration.websocketProvider;
        const recovery =
          transport.status === WebSocketStatus.Connected
            ? provider.sendToken()
            : transport.connect();
        void recovery.catch(() => {
          clearRecovery();
          scheduleRecovery(500 * 2 ** recoveryAttempts);
        });
      }, delayMs);
    };
    const refreshCredential = (): Promise<RefreshOutcome> => {
      credentialRefresh ??= Promise.resolve()
        .then(() => onAuthRefreshRef.current?.() ?? 'rejected')
        .finally(() => {
          credentialRefresh = null;
        });
      return credentialRefresh;
    };
    const warnRefreshUnavailable = (error: unknown) =>
      logger.warn('Collaboration credential refresh unavailable', {
        error,
        context: 'useHocuspocusCollaboration',
      });
    const endSession = () => {
      if (disposed || halted) {
        return;
      }
      halted = true;
      clearRecovery();
      pauseEditing();
      setStatus('disconnected');
      setAwareness(null);
      closeConnection();
      onSessionExpiredRef.current?.();
    };
    const recoverCredentials = () => {
      void authPolicy.recover({
        refresh: refreshCredential,
        onRefreshed: () => scheduleRecovery(),
        onUnavailable: () => scheduleRecovery(1000),
        onExhausted: endSession,
        onError: warnRefreshUnavailable,
      });
    };
    const refreshBeforeReconnecting = async () => {
      let outcome: RefreshOutcome;
      try {
        outcome = await refreshCredential();
      } catch (error) {
        warnRefreshUnavailable(error);
        outcome = 'unavailable';
      }
      if (disposed || halted) {
        return;
      }
      if (outcome === 'rejected') {
        endSession();
        return;
      }
      const held = recoveryHeld;
      recoveryHeld = false;
      if (held || transport.status !== WebSocketStatus.Connected) {
        scheduleRecovery(outcome === 'refreshed' ? 0 : 1000);
      }
    };
    const resumeConnection = () => {
      if (disposed || halted) {
        return;
      }
      if (needsRefreshOnResume(getCollaborationToken())) {
        void refreshBeforeReconnecting();
      } else if (transport.status !== WebSocketStatus.Connected) {
        scheduleRecovery();
      }
    };

    // One retry owner: stop raw-socket reconnects before Hocuspocus schedules
    // its own close timer. Document CLOSE messages still reuse a healthy socket.
    const transport = new HocuspocusProviderWebsocket({
      url,
      autoConnect: false,
      maxAttempts: 1,
      onClose: () => transport.disconnect(),
    });
    const connectionAwareness = createConnectionAwareness(yDoc, {
      name: userName,
      color: userColor,
    });
    const closeConnection = () => {
      provider.destroy();
      transport.destroy();
      const presence = connectionAwareness.meta.get(
        connectionAwareness.clientID
      );
      if (presence) {
        lastPresenceClocks.set(yDoc, presence.clock);
      }
    };
    const provider = new HocuspocusProvider({
      websocketProvider: transport,
      name: noteId,
      document: yDoc,
      awareness: connectionAwareness,
      token: getCollaborationToken,
      onStatus: ({ status: wsStatus }: onStatusParameters) => {
        if (disposed || halted) {
          return;
        }
        if (wsStatus !== WebSocketStatus.Connected) {
          pauseEditing();
        }
        setStatus(
          wsStatus === WebSocketStatus.Connected
            ? 'connecting'
            : mapStatus(wsStatus)
        );
      },
      onClose: ({ event }) => {
        if (disposed || halted) {
          return;
        }
        pauseEditing();
        if (
          event.reason === COLLABORATION_CLOSE_REASON.TOKEN_EXPIRED ||
          event.code === 4401
        ) {
          setStatus('authenticationFailed');
          recoverCredentials();
        } else if (
          event.reason === COLLABORATION_CLOSE_REASON.ACCESS_CHANGED ||
          event.reason === COLLABORATION_CLOSE_REASON.ACCESS_UNAVAILABLE ||
          event.code === 4403
        ) {
          setStatus('connecting');
          onAccessChangedRef.current?.();
          scheduleRecovery(
            event.reason === COLLABORATION_CLOSE_REASON.ACCESS_UNAVAILABLE
              ? 500
              : 0
          );
        } else if (transport.status !== WebSocketStatus.Connected) {
          scheduleRecovery(500);
        }
      },
      onAuthenticated: ({ scope }: onAuthenticatedParameters) => {
        if (disposed || halted) {
          return;
        }
        const recovering = pendingRecovery;
        const isReadOnly = scope === 'readonly';
        setReadOnly(isReadOnly);
        if (isReadOnly) {
          onEditDeniedRef.current?.();
        }
        if (recovering) {
          onAccessChangedRef.current?.();
          provider.startSync();
        }
      },
      onAuthenticationFailed: ({ reason }) => {
        if (disposed || halted) {
          return;
        }
        clearRecovery();
        pauseEditing();
        if (TERMINAL_HANDSHAKE_DENIALS.has(reason)) {
          halted = true;
          setStatus('accessDenied');
          onAccessChangedRef.current?.();
          provider.configuration.websocketProvider.disconnect();
          return;
        }
        setStatus('authenticationFailed');
        if (reason === HANDSHAKE_FAILURE.INTERNAL_ERROR) {
          scheduleRecovery(500 * 2 ** recoveryAttempts);
          return;
        }
        recoverCredentials();
      },
      onSynced: ({ state }) => {
        if (disposed || halted) {
          return;
        }
        setIsSynced(state);
        if (state) {
          clearRecovery();
          recoveryAttempts = 0;
          authPolicy.reset();
          setStatus('connected');
        }
      },
    });
    provider.attach();
    setAwareness(connectionAwareness);
    void transport.connect().catch(() => scheduleRecovery(500));
    const stopResumeListener = onAppResume(resumeConnection);

    return () => {
      disposed = true;
      stopResumeListener();
      clearRecovery();
      closeConnection();
      setStatus('connecting');
      setIsSynced(false);
      setReadOnly(false);
      setAwareness(null);
    };
    // Keyed on the id, not just its presence: a live connection keeps the
    // identity it authenticated with, so each user needs a connection of their own.
  }, [
    enabled,
    noteId,
    userId,
    yDoc,
    userName,
    userColor,
    serverUrl,
    shareToken,
  ]);

  // Every handshake needs a JWT, share token or not, so without a user there
  // is nothing to connect as.
  if (userId === undefined) {
    return {
      status: 'disconnected',
      isConnected: false,
      isSynced: false,
      readOnly: true,
      awareness: null,
    };
  }

  return {
    status,
    isConnected: status === 'connected',
    isSynced,
    readOnly,
    awareness,
  };
}

const COLLABORATION_PATH = '/collaboration';

/** Resolves the WS URL from Vite env, falling back to localhost. */
export function getCollaborationServerUrl(): string {
  const env = import.meta.env;
  const wsUrl = env['VITE_WS_URL'];
  const apiUrl = env['VITE_API_URL'];

  let base: string;
  if (typeof wsUrl === 'string' && wsUrl.length > 0) {
    base = wsUrl;
  } else if (typeof apiUrl === 'string' && apiUrl.length > 0) {
    base = deriveWsBaseUrl(apiUrl);
  } else {
    base = 'http://localhost:3333';
  }

  const wsBase = base.replace(/^http/, 'ws').replace(/\/+$/, '');
  return `${wsBase}${COLLABORATION_PATH}`;
}

/** Reads `VITE_COLLABORATION_MODE` — true for `websocket` or `hybrid`. */
export function isWebSocketEnabled(): boolean {
  const mode = import.meta.env['VITE_COLLABORATION_MODE'] as string | undefined;
  return mode === 'websocket' || mode === 'hybrid';
}

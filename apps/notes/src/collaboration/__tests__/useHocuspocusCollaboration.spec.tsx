import { HocuspocusProvider } from '@hocuspocus/provider';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

import type { RefreshOutcome } from '@knowtis/api-client';
import {
  COLLABORATION_CLOSE_REASON,
  HANDSHAKE_FAILURE,
} from '@knowtis/shared-types';

import {
  getCollaborationServerUrl,
  useHocuspocusCollaboration,
} from '../useHocuspocusCollaboration';

const USER = { name: 'Brave Otter', color: '#4ade80' };

const mockProviderInstances: Array<{
  options: Record<string, unknown>;
  destroy: ReturnType<typeof vi.fn>;
  sendToken: ReturnType<typeof vi.fn>;
  startSync: ReturnType<typeof vi.fn>;
  websocketProvider: {
    status: string;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  };
}> = [];

vi.mock('@hocuspocus/provider', () => ({
  WebSocketStatus: {
    Connecting: 'connecting',
    Connected: 'connected',
    Disconnected: 'disconnected',
  },
  HocuspocusProviderWebsocket: vi.fn(function () {
    return {
      status: 'connected',
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      destroy: vi.fn(),
    };
  }),
  HocuspocusProvider: vi.fn(function (
    this: unknown,
    options: Record<string, unknown>
  ) {
    const websocketProvider = options[
      'websocketProvider'
    ] as (typeof mockProviderInstances)[number]['websocketProvider'];
    const instance = {
      options,
      configuration: { websocketProvider },
      attach: vi.fn(),
      destroy: vi.fn(() => (options['awareness'] as Awareness).destroy()),
      sendToken: vi.fn().mockResolvedValue(undefined),
      startSync: vi.fn(),
      websocketProvider,
    };
    mockProviderInstances.push(instance);
    return instance;
  }),
}));

describe('useHocuspocusCollaboration — auth failure recovery', () => {
  let yDoc: Y.Doc;

  beforeEach(() => {
    mockProviderInstances.length = 0;
    yDoc = new Y.Doc();
  });

  afterEach(() => {
    vi.useRealTimers();
    yDoc.destroy();
  });

  it.each([1000, 4403])(
    'reauthenticates document close %s once while preserving document and awareness',
    async (code) => {
      const onAccessChanged = vi.fn();
      const onSessionExpired = vi.fn();
      yDoc.getMap('local').set('unsent', 'keep');
      const { result } = renderHook(() =>
        useHocuspocusCollaboration({
          noteId: 'note-1',
          yDoc,
          user: USER,
          serverUrl: 'ws://test',
          userId: 'user-1',
          onAccessChanged,
          onSessionExpired,
        })
      );
      const provider = mockProviderInstances[0];
      const close = provider.options['onClose'] as (p: {
        event: { code: number; reason: string };
      }) => void;
      act(() => {
        close?.({
          event: { code, reason: COLLABORATION_CLOSE_REASON.ACCESS_CHANGED },
        });
        close?.({
          event: { code, reason: COLLABORATION_CLOSE_REASON.ACCESS_CHANGED },
        });
      });
      expect(result.current.readOnly).toBe(true);
      expect(result.current.isSynced).toBe(false);
      await waitFor(() => expect(provider.sendToken).toHaveBeenCalledTimes(1));
      act(() => {
        (provider.options['onAuthenticated'] as (p: { scope: string }) => void)(
          { scope: 'readonly' }
        );
      });
      expect(result.current.readOnly).toBe(true);
      expect(provider.startSync).toHaveBeenCalledTimes(1);
      expect(yDoc.getMap('local').get('unsent')).toBe('keep');
      expect(result.current.awareness?.doc).toBe(yDoc);
      expect(provider.destroy).not.toHaveBeenCalled();
      expect(onAccessChanged).toHaveBeenCalled();
      expect(onSessionExpired).not.toHaveBeenCalled();
    }
  );

  it('bounds transient authority retries without destroying local collaboration state', async () => {
    vi.useFakeTimers();
    const onSessionExpired = vi.fn();
    const { result } = renderHook(() =>
      useHocuspocusCollaboration({
        noteId: 'note-1',
        yDoc,
        user: USER,
        serverUrl: 'ws://test',
        userId: 'user-1',
        onSessionExpired,
      })
    );
    const provider = mockProviderInstances[0];
    const close = provider.options['onClose'] as (p: {
      event: { code: number; reason: string };
    }) => void;
    await act(async () => {
      close?.({
        event: {
          code: 1000,
          reason: COLLABORATION_CLOSE_REASON.ACCESS_UNAVAILABLE,
        },
      });
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(provider.sendToken).toHaveBeenCalledTimes(3);
    expect(provider.websocketProvider.disconnect).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe('disconnected');
    expect(result.current.readOnly).toBe(true);
    expect(provider.destroy).not.toHaveBeenCalled();
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it('bounds recovery when authentication succeeds but hydration never synchronizes', async () => {
    vi.useFakeTimers();
    const onSessionExpired = vi.fn();
    const { result } = renderHook(() =>
      useHocuspocusCollaboration({
        noteId: 'note-1',
        yDoc,
        user: USER,
        serverUrl: 'ws://test',
        userId: 'user-1',
        onSessionExpired,
      })
    );
    const provider = mockProviderInstances[0];
    const authenticated = provider.options['onAuthenticated'] as (p: {
      scope: string;
    }) => void;
    const close = provider.options['onClose'] as (p: {
      event: { code: number; reason: string };
    }) => void;
    provider.sendToken.mockImplementation(async () =>
      authenticated({ scope: 'read-write' })
    );
    yDoc.getMap('local').set('draft', 'keep');
    const awareness = result.current.awareness;
    if (!awareness) {
      throw new Error('The connection opened without presence');
    }
    const destroyAwareness = vi.spyOn(awareness, 'destroy');
    await act(async () => {
      close({
        event: {
          code: 1000,
          reason: COLLABORATION_CLOSE_REASON.ACCESS_UNAVAILABLE,
        },
      });
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(provider.sendToken).toHaveBeenCalledTimes(3);
    expect(provider.startSync).toHaveBeenCalledTimes(3);
    expect(provider.websocketProvider.disconnect).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe('disconnected');
    expect(result.current.isSynced).toBe(false);
    expect(result.current.readOnly).toBe(true);
    expect(yDoc.getMap('local').get('draft')).toBe('keep');
    expect(provider.destroy).not.toHaveBeenCalled();
    expect(destroyAwareness).not.toHaveBeenCalled();
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it('clears the full recovery deadline only after successful synchronization', async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() =>
      useHocuspocusCollaboration({
        noteId: 'note-1',
        yDoc,
        user: USER,
        serverUrl: 'ws://test',
        userId: 'user-1',
      })
    );
    const provider = mockProviderInstances[0];
    const authenticated = provider.options['onAuthenticated'] as (p: {
      scope: string;
    }) => void;
    const synced = provider.options['onSynced'] as (p: {
      state: boolean;
    }) => void;
    const close = provider.options['onClose'] as (p: {
      event: { code: number; reason: string };
    }) => void;
    await act(async () => {
      close({
        event: {
          code: 1000,
          reason: COLLABORATION_CLOSE_REASON.ACCESS_CHANGED,
        },
      });
      await vi.advanceTimersByTimeAsync(10);
      authenticated({ scope: 'read-write' });
      await vi.advanceTimersByTimeAsync(1000);
      synced({ state: true });
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(provider.sendToken).toHaveBeenCalledTimes(1);
    expect(provider.startSync).toHaveBeenCalledTimes(1);
    expect(provider.websocketProvider.disconnect).not.toHaveBeenCalled();
    expect(result.current.status).toBe('connected');
    expect(result.current.isSynced).toBe(true);
  });

  it('stops stale link retries on a terminal reauthentication verdict', async () => {
    const onSessionExpired = vi.fn();
    const { result } = renderHook(() =>
      useHocuspocusCollaboration({
        noteId: 'note-1',
        yDoc,
        user: USER,
        serverUrl: 'ws://test',
        userId: 'user-1',
        onSessionExpired,
      })
    );
    const provider = mockProviderInstances[0];
    const fail = provider.options['onAuthenticationFailed'] as (p: {
      reason: string;
    }) => void;
    act(() => {
      fail({ reason: HANDSHAKE_FAILURE.FORBIDDEN });
    });
    expect(result.current.status).toBe('accessDenied');
    expect(result.current.readOnly).toBe(true);
    expect(provider.websocketProvider.disconnect).toHaveBeenCalledTimes(1);
    expect(provider.sendToken).not.toHaveBeenCalled();
    expect(provider.destroy).not.toHaveBeenCalled();
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it('calls onAuthRefresh exactly once when authentication fails', async () => {
    const onAuthRefresh = vi.fn().mockResolvedValue('refreshed');

    renderHook(() =>
      useHocuspocusCollaboration({
        noteId: 'note-1',
        yDoc,
        user: USER,
        serverUrl: 'ws://localhost:3333/collaboration',
        userId: 'user-1',
        onAuthRefresh,
      })
    );

    const provider = mockProviderInstances[0];
    expect(provider).toBeDefined();

    const onAuthenticationFailed = provider.options[
      'onAuthenticationFailed'
    ] as (params: { reason: string }) => void;

    await act(async () => {
      onAuthenticationFailed({ reason: HANDSHAKE_FAILURE.INVALID_TOKEN });
    });
    await act(async () => {
      onAuthenticationFailed({ reason: HANDSHAKE_FAILURE.INVALID_TOKEN });
    });

    await waitFor(() => {
      expect(onAuthRefresh).toHaveBeenCalledTimes(1);
    });
  });

  it('destroys the provider after a failed refresh', async () => {
    const onAuthRefresh = vi.fn().mockResolvedValue('rejected');
    const onSessionExpired = vi.fn();

    const { result } = renderHook(() =>
      useHocuspocusCollaboration({
        noteId: 'note-1',
        yDoc,
        user: USER,
        serverUrl: 'ws://localhost:3333/collaboration',
        userId: 'user-1',
        onAuthRefresh,
        onSessionExpired,
      })
    );

    const provider = mockProviderInstances[0];
    const onAuthenticationFailed = provider.options[
      'onAuthenticationFailed'
    ] as (params: { reason: string }) => void;

    await act(async () => {
      onAuthenticationFailed({ reason: HANDSHAKE_FAILURE.INVALID_TOKEN });
    });

    await waitFor(() => {
      expect(provider.destroy).toHaveBeenCalledTimes(1);
      expect(onSessionExpired).toHaveBeenCalledTimes(1);
    });
    expect(result.current.status).toBe('disconnected');
    expect(result.current.readOnly).toBe(true);
  });

  it('opens the next connection above the presence clock of one whose session expired', async () => {
    const options = {
      noteId: 'note-1',
      yDoc,
      user: USER,
      serverUrl: 'ws://localhost:3333/collaboration',
      userId: 'user-1',
    };
    renderHook(() =>
      useHocuspocusCollaboration({
        ...options,
        onAuthRefresh: vi.fn().mockResolvedValue('rejected'),
      })
    );
    const expired = mockProviderInstances[0];
    const expiredAwareness = expired.options['awareness'] as Awareness;
    await act(async () => {
      (
        expired.options['onAuthenticationFailed'] as (params: {
          reason: string;
        }) => void
      )({ reason: HANDSHAKE_FAILURE.INVALID_TOKEN });
    });
    await waitFor(() => expect(expired.destroy).toHaveBeenCalledOnce());
    const expiredClock =
      expiredAwareness.meta.get(expiredAwareness.clientID)?.clock ?? 0;

    const { result } = renderHook(() => useHocuspocusCollaboration(options));

    const next = result.current.awareness;
    expect(next?.meta.get(next.clientID)?.clock).toBeGreaterThan(expiredClock);
  });

  it('passes onAuthenticationFailed to the HocuspocusProvider constructor', () => {
    renderHook(() =>
      useHocuspocusCollaboration({
        noteId: 'note-1',
        yDoc,
        user: USER,
        serverUrl: 'ws://localhost:3333/collaboration',
        userId: 'user-1',
      })
    );

    const lastCall = vi.mocked(HocuspocusProvider).mock.calls.at(-1);
    expect(lastCall?.[0]).toEqual(
      expect.objectContaining({
        onAuthenticationFailed: expect.any(Function),
      })
    );
  });

  it('destroys the provider and fires onSessionExpired when no onAuthRefresh is configured', async () => {
    const onSessionExpired = vi.fn();

    renderHook(() =>
      useHocuspocusCollaboration({
        noteId: 'note-1',
        yDoc,
        user: USER,
        serverUrl: 'ws://localhost:3333/collaboration',
        userId: 'user-1',
        onSessionExpired,
      })
    );

    const provider = mockProviderInstances[0];
    const onAuthenticationFailed = provider.options[
      'onAuthenticationFailed'
    ] as (params: { reason: string }) => void;

    await act(async () => {
      onAuthenticationFailed({ reason: HANDSHAKE_FAILURE.INVALID_TOKEN });
    });

    await waitFor(() => {
      expect(provider.destroy).toHaveBeenCalledTimes(1);
      expect(onSessionExpired).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps the provider alive when onAuthRefresh throws', async () => {
    const onAuthRefresh = vi.fn().mockRejectedValue(new Error('network down'));
    const onSessionExpired = vi.fn();

    renderHook(() =>
      useHocuspocusCollaboration({
        noteId: 'note-1',
        yDoc,
        user: USER,
        serverUrl: 'ws://localhost:3333/collaboration',
        userId: 'user-1',
        onAuthRefresh,
        onSessionExpired,
      })
    );

    const provider = mockProviderInstances[0];
    const onAuthenticationFailed = provider.options[
      'onAuthenticationFailed'
    ] as (params: { reason: string }) => void;

    await act(async () => {
      onAuthenticationFailed({ reason: HANDSHAKE_FAILURE.INVALID_TOKEN });
    });

    await waitFor(() => {
      expect(onAuthRefresh).toHaveBeenCalledTimes(1);
    });
    expect(provider.destroy).not.toHaveBeenCalled();
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it('gives the attempt back so the next auth failure refreshes again', async () => {
    const onAuthRefresh = vi.fn().mockResolvedValue('unavailable');
    const onSessionExpired = vi.fn();

    renderHook(() =>
      useHocuspocusCollaboration({
        noteId: 'note-1',
        yDoc,
        user: USER,
        serverUrl: 'ws://localhost:3333/collaboration',
        userId: 'user-1',
        onAuthRefresh,
        onSessionExpired,
      })
    );

    const provider = mockProviderInstances[0];
    const onAuthenticationFailed = provider.options[
      'onAuthenticationFailed'
    ] as (params: { reason: string }) => void;

    await act(async () => {
      onAuthenticationFailed({ reason: HANDSHAKE_FAILURE.INVALID_TOKEN });
    });
    await waitFor(() => {
      expect(onAuthRefresh).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      onAuthenticationFailed({ reason: HANDSHAKE_FAILURE.INVALID_TOKEN });
    });
    await waitFor(() => {
      expect(onAuthRefresh).toHaveBeenCalledTimes(2);
    });

    expect(provider.destroy).not.toHaveBeenCalled();
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it('does not destroy the provider if a second auth failure fires while refresh is in-flight and refresh succeeds', async () => {
    let resolveRefresh: ((value: RefreshOutcome) => void) | undefined;
    const onAuthRefresh = vi.fn(
      () =>
        new Promise<RefreshOutcome>((resolve) => {
          resolveRefresh = resolve;
        })
    );
    const onSessionExpired = vi.fn();

    renderHook(() =>
      useHocuspocusCollaboration({
        noteId: 'note-1',
        yDoc,
        user: USER,
        serverUrl: 'ws://localhost:3333/collaboration',
        userId: 'user-1',
        onAuthRefresh,
        onSessionExpired,
      })
    );

    const provider = mockProviderInstances[0];
    const onAuthenticationFailed = provider.options[
      'onAuthenticationFailed'
    ] as (params: { reason: string }) => void;

    await act(async () => {
      onAuthenticationFailed({ reason: HANDSHAKE_FAILURE.INVALID_TOKEN });
    });
    await act(async () => {
      onAuthenticationFailed({ reason: HANDSHAKE_FAILURE.INVALID_TOKEN });
    });

    await act(async () => {
      resolveRefresh?.('refreshed');
    });

    await waitFor(() => {
      expect(onAuthRefresh).toHaveBeenCalledTimes(1);
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(provider.destroy).not.toHaveBeenCalled();
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it('rules the note out on denial without touching the session', async () => {
    const onAuthRefresh = vi.fn().mockResolvedValue('refreshed');
    const onSessionExpired = vi.fn();

    const { result } = renderHook(() =>
      useHocuspocusCollaboration({
        noteId: 'note-1',
        yDoc,
        user: USER,
        serverUrl: 'ws://localhost:3333/collaboration',
        userId: 'user-1',
        onAuthRefresh,
        onSessionExpired,
      })
    );

    const provider = mockProviderInstances[0];
    const onAuthenticationFailed = provider.options[
      'onAuthenticationFailed'
    ] as (params: { reason: string }) => void;

    await act(async () => {
      onAuthenticationFailed({ reason: HANDSHAKE_FAILURE.FORBIDDEN });
    });

    await waitFor(() => {
      expect(result.current.status).toBe('accessDenied');
    });
    expect(provider.destroy).not.toHaveBeenCalled();
    expect(provider.websocketProvider.disconnect).toHaveBeenCalledTimes(1);
    expect(onAuthRefresh).not.toHaveBeenCalled();
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it('leaves a server fault to the reconnect without spending the refresh attempt', async () => {
    const onAuthRefresh = vi.fn().mockResolvedValue('refreshed');
    const onSessionExpired = vi.fn();

    renderHook(() =>
      useHocuspocusCollaboration({
        noteId: 'note-1',
        yDoc,
        user: USER,
        serverUrl: 'ws://localhost:3333/collaboration',
        userId: 'user-1',
        onAuthRefresh,
        onSessionExpired,
      })
    );

    const provider = mockProviderInstances[0];
    const onAuthenticationFailed = provider.options[
      'onAuthenticationFailed'
    ] as (params: { reason: string }) => void;

    await act(async () => {
      onAuthenticationFailed({ reason: HANDSHAKE_FAILURE.INTERNAL_ERROR });
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(onAuthRefresh).not.toHaveBeenCalled();
    expect(provider.destroy).not.toHaveBeenCalled();
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it('gives an unrecognised reason the refresh attempt, like an older server would need', async () => {
    const onAuthRefresh = vi.fn().mockResolvedValue('refreshed');

    renderHook(() =>
      useHocuspocusCollaboration({
        noteId: 'note-1',
        yDoc,
        user: USER,
        serverUrl: 'ws://localhost:3333/collaboration',
        userId: 'user-1',
        onAuthRefresh,
      })
    );

    const provider = mockProviderInstances[0];
    const onAuthenticationFailed = provider.options[
      'onAuthenticationFailed'
    ] as (params: { reason: string }) => void;

    await act(async () => {
      onAuthenticationFailed({ reason: 'permission-denied' });
    });

    await waitFor(() => {
      expect(onAuthRefresh).toHaveBeenCalledTimes(1);
    });
    expect(provider.destroy).not.toHaveBeenCalled();
  });

  it('does not fire onSessionExpired when the hook unmounts before a rejected refresh lands', async () => {
    let resolveRefresh: ((value: RefreshOutcome) => void) | undefined;
    const onAuthRefresh = vi.fn(
      () =>
        new Promise<RefreshOutcome>((resolve) => {
          resolveRefresh = resolve;
        })
    );
    const onSessionExpired = vi.fn();

    const { unmount } = renderHook(() =>
      useHocuspocusCollaboration({
        noteId: 'note-1',
        yDoc,
        user: USER,
        serverUrl: 'ws://localhost:3333/collaboration',
        userId: 'user-1',
        onAuthRefresh,
        onSessionExpired,
      })
    );

    const provider = mockProviderInstances[0];
    const onAuthenticationFailed = provider.options[
      'onAuthenticationFailed'
    ] as (params: { reason: string }) => void;

    await act(async () => {
      onAuthenticationFailed({ reason: HANDSHAKE_FAILURE.INVALID_TOKEN });
    });
    unmount();
    await act(async () => {
      resolveRefresh?.('rejected');
    });

    await waitFor(() => {
      expect(onAuthRefresh).toHaveBeenCalledTimes(1);
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(provider.destroy).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
  });
});

describe('useHocuspocusCollaboration — identity', () => {
  let yDoc: Y.Doc;

  beforeEach(() => {
    mockProviderInstances.length = 0;
    yDoc = new Y.Doc();
  });

  afterEach(() => {
    yDoc.destroy();
  });

  function renderFor(userId: string | undefined) {
    return renderHook(
      ({ user }: { user: string | undefined }) =>
        useHocuspocusCollaboration({
          noteId: 'note-1',
          userId: user,
          yDoc,
          user: USER,
          serverUrl: 'ws://test',
        }),
      { initialProps: { user: userId } }
    );
  }

  it('closes the connection and opens a new one when another user signs in', () => {
    const { rerender } = renderFor('user-a');
    const first = mockProviderInstances[0];

    rerender({ user: 'user-b' });

    expect(first.destroy).toHaveBeenCalledOnce();
    expect(first.websocketProvider.destroy).toHaveBeenCalledOnce();
    expect(mockProviderInstances).toHaveLength(2);
  });

  it('gives the new connection presence of its own, since closing one destroys its awareness', () => {
    const { result, rerender } = renderFor('user-a');
    const firstAwareness = result.current.awareness;

    rerender({ user: 'user-b' });

    expect(firstAwareness?.getLocalState()).toBeNull();
    expect(result.current.awareness).not.toBe(firstAwareness);
    expect(result.current.awareness).toBe(
      mockProviderInstances[1].options['awareness']
    );
    expect(result.current.awareness?.getLocalState()).toEqual({ user: USER });
  });

  it('closes the connection and opens none when the user signs out', () => {
    const { result, rerender } = renderFor('user-a');
    const first = mockProviderInstances[0];

    rerender({ user: undefined });

    expect(first.destroy).toHaveBeenCalledOnce();
    expect(first.websocketProvider.destroy).toHaveBeenCalledOnce();
    expect(mockProviderInstances).toHaveLength(1);
    expect(result.current).toEqual({
      status: 'disconnected',
      isConnected: false,
      isSynced: false,
      readOnly: true,
      awareness: null,
    });
  });

  it('opens a single connection once a user signs in', () => {
    const { result, rerender } = renderFor(undefined);

    expect(mockProviderInstances).toHaveLength(0);
    expect(result.current).toEqual({
      status: 'disconnected',
      isConnected: false,
      isSynced: false,
      readOnly: true,
      awareness: null,
    });

    rerender({ user: 'user-a' });

    expect(mockProviderInstances).toHaveLength(1);
    expect(result.current).toEqual({
      status: 'connecting',
      isConnected: false,
      isSynced: false,
      readOnly: false,
      awareness: mockProviderInstances[0].options['awareness'],
    });
  });

  it('keeps the connection across a re-render for the same user', () => {
    const { result, rerender } = renderFor('user-a');
    const awareness = result.current.awareness;

    rerender({ user: 'user-a' });

    expect(mockProviderInstances).toHaveLength(1);
    expect(mockProviderInstances[0].destroy).not.toHaveBeenCalled();
    expect(result.current.awareness).toBe(awareness);
  });

  it('keeps the connection when the same name and color arrive as a new object', () => {
    const { rerender } = renderHook(
      ({ user }: { user: typeof USER }) =>
        useHocuspocusCollaboration({
          noteId: 'note-1',
          userId: 'user-a',
          yDoc,
          user,
          serverUrl: 'ws://test',
        }),
      { initialProps: { user: USER } }
    );

    rerender({ user: { ...USER } });

    expect(mockProviderInstances).toHaveLength(1);
    expect(mockProviderInstances[0].destroy).not.toHaveBeenCalled();
  });
});

describe('getCollaborationServerUrl', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_WS_URL', undefined);
    vi.stubEnv('VITE_API_URL', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('opens the collaboration path on the configured origin over wss', () => {
    vi.stubEnv('VITE_WS_URL', 'https://api.example.com/');

    expect(getCollaborationServerUrl()).toBe(
      'wss://api.example.com/collaboration'
    );
  });

  it('falls back to the local API in development', () => {
    vi.stubEnv('DEV', true);

    expect(getCollaborationServerUrl()).toBe(
      'ws://localhost:3333/collaboration'
    );
  });

  it('refuses to guess an origin outside development', () => {
    vi.stubEnv('DEV', false);

    expect(() => getCollaborationServerUrl()).toThrow(
      'VITE_WS_URL or VITE_API_URL must be set outside development'
    );
  });
});

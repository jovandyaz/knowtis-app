import { MessageType } from '@hocuspocus/provider';
import { createTokenStorage, type TokenStorage } from '@jovandyaz/auth-react';
import { act, renderHook } from '@testing-library/react';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyAwarenessUpdate,
  Awareness,
  encodeAwarenessUpdate,
} from 'y-protocols/awareness';
import { writeSyncStep2 } from 'y-protocols/sync';
import * as Y from 'yjs';

import type { RefreshOutcome } from '@knowtis/api-client';
import {
  COLLABORATION_CLOSE_REASON,
  HANDSHAKE_FAILURE,
} from '@knowtis/shared-types';

import type * as AppResume from '../../native/use-app-resume';
import { setTokenStorage } from '../token-provider';
import { useHocuspocusCollaboration } from '../useHocuspocusCollaboration';

const resumeListeners = vi.hoisted(() => new Set<() => void>());

vi.mock('../../native/use-app-resume', async (importOriginal) => ({
  ...(await importOriginal<typeof AppResume>()),
  onAppResume: (listener: () => void) => {
    resumeListeners.add(listener);
    return () => resumeListeners.delete(listener);
  },
}));

const NOTE_ID = 'transport-recovery';
const USER = { name: 'Brave Otter', color: '#4ade80' };
const COLLABORATOR = { name: 'Quiet Heron', color: '#22d3ee' };
const CURSOR_MOVES = 20;

/** Only the network boundary is controlled: the hook, provider, retry timers,
 *  authentication messages, and Yjs synchronization use their actual code. */
class ControlledWebSocket extends EventTarget {
  static instances: ControlledWebSocket[] = [];
  static onOpen: (socket: ControlledWebSocket) => void = () => undefined;
  readyState = 0;
  binaryType = 'arraybuffer';
  readonly sent: Uint8Array[] = [];

  constructor(_url: string) {
    super();
    ControlledWebSocket.instances.push(this);
    setTimeout(() => {
      if (this.readyState === 3) {
        return;
      }
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
      this.receive(new Uint8Array([MessageType.Ping]));
      ControlledWebSocket.onOpen(this);
    }, 10);
  }

  send(data: Uint8Array) {
    this.sent.push(new Uint8Array(data));
  }

  close() {
    if (this.readyState === 3) {
      return;
    }
    this.readyState = 3;
    queueMicrotask(() =>
      this.dispatchEvent(new CloseEvent('close', { code: 1000 }))
    );
  }

  serverClose(code: number, reason: string) {
    if (this.readyState === 3) {
      return;
    }
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent('close', { code, reason }));
  }

  receive(data: Uint8Array) {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }

  get authenticationTokens() {
    return this.sent.flatMap((data) => {
      if (data.length === 1) {
        return [];
      }
      const decoder = decoding.createDecoder(data);
      decoding.readVarString(decoder);
      if (decoding.readVarUint(decoder) !== MessageType.Auth) {
        return [];
      }
      decoding.readVarUint(decoder);
      return [decoding.readVarString(decoder)];
    });
  }

  get authenticationAttempts() {
    return this.authenticationTokens.length;
  }

  get awarenessUpdates() {
    return this.sent.flatMap((data) => {
      if (data.length === 1) {
        return [];
      }
      const decoder = decoding.createDecoder(data);
      decoding.readVarString(decoder);
      if (decoding.readVarUint(decoder) !== MessageType.Awareness) {
        return [];
      }
      return [decoding.readVarUint8Array(decoder)];
    });
  }
}

function presenceOnServer(clientId: number) {
  const serverDoc = new Y.Doc();
  const serverAwareness = new Awareness(serverDoc);
  for (const socket of ControlledWebSocket.instances) {
    for (const update of socket.awarenessUpdates) {
      applyAwarenessUpdate(serverAwareness, update, socket);
    }
  }
  const state = serverAwareness.getStates().get(clientId);
  serverAwareness.destroy();
  serverDoc.destroy();
  return state;
}

function message(
  type: MessageType,
  write: (encoder: encoding.Encoder) => void
) {
  const encoder = encoding.createEncoder();
  encoding.writeVarString(encoder, NOTE_ID);
  encoding.writeVarUint(encoder, type);
  write(encoder);
  return encoding.toUint8Array(encoder);
}

function authenticateAndSync(
  socket: ControlledWebSocket,
  scope = 'read-write'
) {
  socket.receive(
    message(MessageType.Auth, (encoder) => {
      encoding.writeVarUint(encoder, 2); // Hocuspocus authenticated response.
      encoding.writeVarString(encoder, scope);
    })
  );
  const serverDoc = new Y.Doc();
  socket.receive(
    message(MessageType.Sync, (encoder) => writeSyncStep2(encoder, serverDoc))
  );
  serverDoc.destroy();
}

function deny(socket: ControlledWebSocket, reason: string) {
  socket.receive(
    message(MessageType.Auth, (encoder) => {
      encoding.writeVarUint(encoder, 1); // Hocuspocus permission-denied response.
      encoding.writeVarString(encoder, reason);
    })
  );
}

describe('useHocuspocusCollaboration — actual transport recovery', () => {
  let yDoc: Y.Doc;
  let tokens: TokenStorage;
  let unmount: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    tokens = createTokenStorage();
    setTokenStorage(tokens);
    vi.stubGlobal('WebSocket', ControlledWebSocket);
    ControlledWebSocket.instances = [];
    ControlledWebSocket.onOpen = () => undefined;
    yDoc = new Y.Doc();
    yDoc.getMap('draft').set('text', 'keep');
  });

  afterEach(() => {
    unmount?.();
    unmount = undefined;
    yDoc.destroy();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    setTokenStorage(createTokenStorage());
  });

  function mount() {
    const onSessionExpired = vi.fn();
    const onAuthRefresh = vi.fn();
    const hook = renderHook(() =>
      useHocuspocusCollaboration({
        noteId: NOTE_ID,
        yDoc,
        user: USER,
        serverUrl: 'ws://controlled',
        userId: 'user-1',
        onSessionExpired,
        onAuthRefresh,
      })
    );
    unmount = hook.unmount;
    return { ...hook, onSessionExpired, onAuthRefresh };
  }

  it.each([
    [4403, COLLABORATION_CLOSE_REASON.ACCESS_UNAVAILABLE],
    [1006, ''],
  ])(
    'bounds raw close %s to three recoveries and stays stopped',
    async (code, reason) => {
      ControlledWebSocket.onOpen = (socket) => {
        setTimeout(() => socket.serverClose(code, reason), 20);
      };
      const { result, onSessionExpired, onAuthRefresh } = mount();
      await act(async () => vi.advanceTimersByTimeAsync(30000));
      expect(ControlledWebSocket.instances).toHaveLength(4);
      expect(
        ControlledWebSocket.instances.reduce(
          (total, socket) => total + socket.authenticationAttempts,
          0
        )
      ).toBe(4);
      expect(result.current).toMatchObject({
        status: 'disconnected',
        readOnly: true,
        isSynced: false,
      });
      expect(yDoc.getMap('draft').get('text')).toBe('keep');
      expect(result.current.awareness?.doc).toBe(yDoc);
      expect(onSessionExpired).not.toHaveBeenCalled();
      expect(onAuthRefresh).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTimeAsync(30000));
      expect(ControlledWebSocket.instances).toHaveLength(4);
    }
  );

  it('recovers an ordinary network close and synchronizes the same document', async () => {
    ControlledWebSocket.onOpen = (socket) => {
      if (ControlledWebSocket.instances.length === 1) {
        setTimeout(() => socket.serverClose(1006, ''), 20);
      } else {
        setTimeout(() => authenticateAndSync(socket), 1);
      }
    };
    const { result } = mount();
    await act(async () => vi.advanceTimersByTimeAsync(30000));
    expect(ControlledWebSocket.instances).toHaveLength(2);
    expect(result.current).toMatchObject({
      status: 'connected',
      isSynced: true,
      readOnly: false,
    });
    expect(yDoc.getMap('draft').get('text')).toBe('keep');
  });

  it('cancels pending reconnects on unmount', async () => {
    ControlledWebSocket.onOpen = (socket) => {
      setTimeout(
        () =>
          socket.serverClose(
            4403,
            COLLABORATION_CLOSE_REASON.ACCESS_UNAVAILABLE
          ),
        20
      );
    };
    const hook = mount();
    await act(async () => vi.advanceTimersByTimeAsync(40));
    hook.unmount();
    unmount = undefined;
    await act(async () => vi.advanceTimersByTimeAsync(30000));
    expect(ControlledWebSocket.instances).toHaveLength(1);
  });

  it('stops terminal document denial without expiring the user session', async () => {
    ControlledWebSocket.onOpen = (socket) => {
      deny(socket, HANDSHAKE_FAILURE.FORBIDDEN);
    };
    const { result, onSessionExpired, onAuthRefresh } = mount();
    await act(async () => vi.advanceTimersByTimeAsync(30000));
    expect(ControlledWebSocket.instances).toHaveLength(1);
    expect(result.current.status).toBe('accessDenied');
    expect(onSessionExpired).not.toHaveBeenCalled();
    expect(onAuthRefresh).not.toHaveBeenCalled();
  });

  it('closes the connection and authenticates a new one on the same document when another user signs in', async () => {
    tokens.setAccessToken('token-a');
    ControlledWebSocket.onOpen = (socket) => {
      setTimeout(() => authenticateAndSync(socket), 1);
    };
    const hook = renderHook(
      ({ userId }: { userId: string }) =>
        useHocuspocusCollaboration({
          noteId: NOTE_ID,
          userId,
          yDoc,
          user: USER,
          serverUrl: 'ws://controlled',
        }),
      { initialProps: { userId: 'user-a' } }
    );
    unmount = hook.unmount;
    await act(async () => vi.advanceTimersByTimeAsync(20));
    const [first] = ControlledWebSocket.instances;

    tokens.setAccessToken('token-b');
    hook.rerender({ userId: 'user-b' });
    await act(async () => vi.advanceTimersByTimeAsync(20));

    expect(first.readyState).toBe(3);
    expect(first.authenticationTokens).toEqual(['token-a']);
    expect(ControlledWebSocket.instances).toHaveLength(2);
    expect(ControlledWebSocket.instances[1].authenticationTokens).toEqual([
      'token-b',
    ]);
    expect(hook.result.current).toMatchObject({
      status: 'connected',
      isSynced: true,
    });
    expect(yDoc.getMap('draft').get('text')).toBe('keep');
  });

  it('expires the session once and opens no connection once the user is signed out', async () => {
    tokens.setAccessToken('token-a');
    ControlledWebSocket.onOpen = (socket) => {
      setTimeout(() => {
        const [token] = socket.authenticationTokens;
        deny(
          socket,
          token
            ? HANDSHAKE_FAILURE.INVALID_TOKEN
            : HANDSHAKE_FAILURE.AUTH_REQUIRED
        );
      }, 1);
    };
    const onSessionExpired = vi.fn();
    const onAuthRefresh = vi.fn().mockResolvedValue('rejected');
    const initialProps: { userId: string | undefined } = { userId: 'user-a' };
    const hook = renderHook(
      ({ userId }) =>
        useHocuspocusCollaboration({
          noteId: NOTE_ID,
          userId,
          yDoc,
          user: USER,
          serverUrl: 'ws://controlled',
          onSessionExpired,
          onAuthRefresh,
        }),
      { initialProps }
    );
    unmount = hook.unmount;
    await act(async () => vi.advanceTimersByTimeAsync(20));
    expect(onSessionExpired).toHaveBeenCalledOnce();

    tokens.clearTokens();
    hook.rerender({ userId: undefined });
    await act(async () => vi.advanceTimersByTimeAsync(30000));

    expect(onSessionExpired).toHaveBeenCalledOnce();
    expect(onAuthRefresh).toHaveBeenCalledOnce();
    expect(ControlledWebSocket.instances).toHaveLength(1);
    expect(hook.result.current).toEqual({
      status: 'disconnected',
      isConnected: false,
      isSynced: false,
      readOnly: true,
      awareness: null,
    });
  });

  it('reauthenticates a document close over the healthy socket and retains awareness', async () => {
    ControlledWebSocket.onOpen = (socket) => {
      setTimeout(() => authenticateAndSync(socket), 1);
    };
    const { result } = mount();
    const awareness = result.current.awareness;
    if (!awareness) {
      throw new Error('The connection opened without presence');
    }
    const destroyAwareness = vi.spyOn(awareness, 'destroy');
    await act(async () => vi.advanceTimersByTimeAsync(20));
    const socket = ControlledWebSocket.instances[0];
    expect(result.current.isSynced).toBe(true);
    await act(async () => {
      socket.receive(
        message(MessageType.CLOSE, (encoder) =>
          encoding.writeVarString(
            encoder,
            COLLABORATION_CLOSE_REASON.ACCESS_CHANGED
          )
        )
      );
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(socket.authenticationAttempts).toBe(2);
    await act(async () => {
      authenticateAndSync(socket, 'readonly');
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(ControlledWebSocket.instances).toHaveLength(1);
    expect(result.current).toMatchObject({
      status: 'connected',
      readOnly: true,
      isSynced: true,
    });
    expect(yDoc.getMap('draft').get('text')).toBe('keep');
    expect(destroyAwareness).not.toHaveBeenCalled();
    expect(result.current.awareness).toBe(awareness);
  });
});

const MINUTE_MS = 60_000;

function tokenExpiringAt(expiresAtMs: number): string {
  const payload = btoa(
    JSON.stringify({ sub: 'user-1', exp: Math.floor(expiresAtMs / 1000) })
  );
  return `header.${payload}.signature`;
}

function resumeApp() {
  for (const listener of [...resumeListeners]) {
    listener();
  }
}

function stayInBackground(ms: number) {
  vi.setSystemTime(Date.now() + ms);
}

describe('useHocuspocusCollaboration — app resume', () => {
  let yDoc: Y.Doc;
  let tokens: TokenStorage;
  let unmount: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    tokens = createTokenStorage();
    setTokenStorage(tokens);
    vi.stubGlobal('WebSocket', ControlledWebSocket);
    ControlledWebSocket.instances = [];
    ControlledWebSocket.onOpen = (socket) => {
      setTimeout(() => authenticateAndSync(socket), 1);
    };
    yDoc = new Y.Doc();
    yDoc.getMap('draft').set('text', 'keep');
  });

  afterEach(() => {
    unmount?.();
    unmount = undefined;
    yDoc.destroy();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    setTokenStorage(createTokenStorage());
  });

  async function mountSynced(onAuthRefresh: () => Promise<RefreshOutcome>) {
    const onSessionExpired = vi.fn();
    const hook = renderHook(() =>
      useHocuspocusCollaboration({
        noteId: NOTE_ID,
        userId: 'user-1',
        yDoc,
        user: USER,
        serverUrl: 'ws://controlled',
        onSessionExpired,
        onAuthRefresh,
      })
    );
    unmount = hook.unmount;
    await act(async () => vi.advanceTimersByTimeAsync(20));
    expect(hook.result.current.isSynced).toBe(true);
    return { ...hook, onSessionExpired };
  }

  function pendingRefresh() {
    let finish: (outcome: RefreshOutcome) => void = () => undefined;
    const socketsWhenCalled: number[] = [];
    const onAuthRefresh = vi.fn(() => {
      socketsWhenCalled.push(ControlledWebSocket.instances.length);
      return new Promise<RefreshOutcome>((resolve) => {
        finish = resolve;
      });
    });
    return {
      onAuthRefresh,
      socketsWhenCalled,
      finish: (outcome: RefreshOutcome) => finish(outcome),
    };
  }

  it('refreshes before reconnecting on resume', async () => {
    tokens.setAccessToken(tokenExpiringAt(Date.now() + 90_000));
    const refresh = pendingRefresh();
    const { result } = await mountSynced(refresh.onAuthRefresh);

    stayInBackground(10 * MINUTE_MS);
    act(() => ControlledWebSocket.instances[0].serverClose(1006, ''));
    act(() => resumeApp());
    await act(async () => vi.advanceTimersByTimeAsync(5000));

    expect(refresh.socketsWhenCalled).toEqual([1]);
    expect(ControlledWebSocket.instances).toHaveLength(1);

    const fresh = tokenExpiringAt(Date.now() + 15 * MINUTE_MS);
    await act(async () => {
      tokens.setAccessToken(fresh);
      refresh.finish('refreshed');
      await vi.advanceTimersByTimeAsync(20);
    });

    expect(ControlledWebSocket.instances).toHaveLength(2);
    expect(ControlledWebSocket.instances[1].authenticationTokens).toEqual([
      fresh,
    ]);
    expect(result.current).toMatchObject({
      status: 'connected',
      isSynced: true,
      readOnly: false,
    });
    expect(yDoc.getMap('draft').get('text')).toBe('keep');
  });

  it('holds a reconnect that starts while the resume refresh is pending', async () => {
    tokens.setAccessToken(tokenExpiringAt(Date.now() + 90_000));
    const refresh = pendingRefresh();
    const { result } = await mountSynced(refresh.onAuthRefresh);

    stayInBackground(10 * MINUTE_MS);
    act(() => resumeApp());
    act(() => ControlledWebSocket.instances[0].serverClose(1006, ''));
    await act(async () => vi.advanceTimersByTimeAsync(5000));

    expect(ControlledWebSocket.instances).toHaveLength(1);

    const fresh = tokenExpiringAt(Date.now() + 15 * MINUTE_MS);
    await act(async () => {
      tokens.setAccessToken(fresh);
      refresh.finish('refreshed');
      await vi.advanceTimersByTimeAsync(20);
    });

    expect(ControlledWebSocket.instances[1].authenticationTokens).toEqual([
      fresh,
    ]);
    expect(result.current.status).toBe('connected');
  });

  it('reconnects with a token that is still valid without refreshing it', async () => {
    const valid = tokenExpiringAt(Date.now() + 15 * MINUTE_MS);
    tokens.setAccessToken(valid);
    const onAuthRefresh = vi.fn();
    const { result } = await mountSynced(onAuthRefresh);

    stayInBackground(2 * MINUTE_MS);
    act(() => ControlledWebSocket.instances[0].serverClose(1006, ''));
    act(() => resumeApp());
    await act(async () => vi.advanceTimersByTimeAsync(1000));

    expect(onAuthRefresh).not.toHaveBeenCalled();
    expect(ControlledWebSocket.instances).toHaveLength(2);
    expect(ControlledWebSocket.instances[1].authenticationTokens).toEqual([
      valid,
    ]);
    expect(result.current.status).toBe('connected');
  });

  it('leaves a live connection alone when the token is still valid', async () => {
    tokens.setAccessToken(tokenExpiringAt(Date.now() + 15 * MINUTE_MS));
    const onAuthRefresh = vi.fn();
    await mountSynced(onAuthRefresh);

    act(() => resumeApp());
    await act(async () => vi.advanceTimersByTimeAsync(1000));

    expect(onAuthRefresh).not.toHaveBeenCalled();
    expect(ControlledWebSocket.instances).toHaveLength(1);
    expect(ControlledWebSocket.instances[0].authenticationAttempts).toBe(1);
  });

  it('ends the session without reconnecting when the resume refresh is rejected', async () => {
    tokens.setAccessToken(tokenExpiringAt(Date.now() + 90_000));
    const onAuthRefresh = vi.fn().mockResolvedValue('rejected');
    const { result, onSessionExpired } = await mountSynced(onAuthRefresh);

    stayInBackground(10 * MINUTE_MS);
    act(() => ControlledWebSocket.instances[0].serverClose(1006, ''));
    act(() => resumeApp());
    await act(async () => vi.advanceTimersByTimeAsync(30000));

    expect(ControlledWebSocket.instances).toHaveLength(1);
    expect(onSessionExpired).toHaveBeenCalledOnce();
    expect(result.current).toMatchObject({
      status: 'disconnected',
      isSynced: false,
      readOnly: true,
      awareness: null,
    });
    expect(yDoc.getMap('draft').get('text')).toBe('keep');
  });

  it('falls back to its own retries when the resume refresh cannot reach the server', async () => {
    tokens.setAccessToken(tokenExpiringAt(Date.now() + 90_000));
    const onAuthRefresh = vi.fn().mockResolvedValue('unavailable');
    const { onSessionExpired } = await mountSynced(onAuthRefresh);

    stayInBackground(10 * MINUTE_MS);
    act(() => ControlledWebSocket.instances[0].serverClose(1006, ''));
    act(() => resumeApp());
    await act(async () => vi.advanceTimersByTimeAsync(2000));

    expect(ControlledWebSocket.instances).toHaveLength(2);
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it('holds every reconnect while a refresh after an expired-token close is pending', async () => {
    tokens.setAccessToken(tokenExpiringAt(Date.now() + 90_000));
    const refresh = pendingRefresh();
    const { result } = await mountSynced(refresh.onAuthRefresh);
    const [socket] = ControlledWebSocket.instances;

    stayInBackground(2 * MINUTE_MS);
    act(() =>
      socket.receive(
        message(MessageType.CLOSE, (encoder) =>
          encoding.writeVarString(
            encoder,
            COLLABORATION_CLOSE_REASON.TOKEN_EXPIRED
          )
        )
      )
    );
    act(() => socket.serverClose(1006, ''));
    await act(async () => vi.advanceTimersByTimeAsync(30000));

    expect(refresh.onAuthRefresh).toHaveBeenCalledOnce();
    expect(ControlledWebSocket.instances).toHaveLength(1);

    const fresh = tokenExpiringAt(Date.now() + 15 * MINUTE_MS);
    await act(async () => {
      tokens.setAccessToken(fresh);
      refresh.finish('refreshed');
      await vi.advanceTimersByTimeAsync(20);
    });

    expect(ControlledWebSocket.instances).toHaveLength(2);
    expect(ControlledWebSocket.instances[1].authenticationTokens).toEqual([
      fresh,
    ]);
    expect(result.current.status).toBe('connected');
  });
});

describe('useHocuspocusCollaboration — presence on every connection', () => {
  let yDoc: Y.Doc;
  let tokens: TokenStorage;
  const unmounts: Array<() => void> = [];

  beforeEach(() => {
    vi.useFakeTimers();
    tokens = createTokenStorage();
    tokens.setAccessToken('token-a');
    setTokenStorage(tokens);
    vi.stubGlobal('WebSocket', ControlledWebSocket);
    ControlledWebSocket.instances = [];
    ControlledWebSocket.onOpen = (socket) => {
      setTimeout(() => authenticateAndSync(socket), 1);
    };
    yDoc = new Y.Doc();
  });

  afterEach(() => {
    unmounts.splice(0).forEach((unmount) => unmount());
    yDoc.destroy();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    setTokenStorage(createTokenStorage());
  });

  function connect(
    initialProps: { userId: string },
    options: { reactStrictMode?: boolean } = {}
  ) {
    const hook = renderHook(
      ({ userId }: { userId: string }) =>
        useHocuspocusCollaboration({
          noteId: NOTE_ID,
          userId,
          yDoc,
          user: USER,
          serverUrl: 'ws://controlled',
        }),
      { initialProps, ...options }
    );
    unmounts.push(hook.unmount);
    return hook;
  }

  function lastSocket() {
    const socket = ControlledWebSocket.instances.at(-1);
    if (!socket) {
      throw new Error('No connection was opened');
    }
    return socket;
  }

  it('broadcasts the local user on the connection opened for another user', async () => {
    const hook = connect({ userId: 'user-a' });
    await act(async () => vi.advanceTimersByTimeAsync(20));
    expect(presenceOnServer(yDoc.clientID)?.['user']).toEqual(USER);
    act(() => {
      for (let position = 1; position <= CURSOR_MOVES; position++) {
        hook.result.current.awareness?.setLocalStateField('cursor', {
          anchor: position,
          head: position,
        });
      }
    });

    tokens.setAccessToken('token-b');
    hook.rerender({ userId: 'user-b' });
    await act(async () => vi.advanceTimersByTimeAsync(20));

    expect(ControlledWebSocket.instances).toHaveLength(2);
    expect(hook.result.current.awareness?.getLocalState()?.['user']).toEqual(
      USER
    );
    expect(presenceOnServer(yDoc.clientID)?.['user']).toEqual(USER);
  });

  it('receives collaborators on the connection opened for another user', async () => {
    const hook = connect({ userId: 'user-a' });
    await act(async () => vi.advanceTimersByTimeAsync(20));
    tokens.setAccessToken('token-b');
    hook.rerender({ userId: 'user-b' });
    await act(async () => vi.advanceTimersByTimeAsync(20));
    const collaboratorDoc = new Y.Doc();
    const collaborator = new Awareness(collaboratorDoc);
    collaborator.setLocalStateField('user', COLLABORATOR);
    const awareness = hook.result.current.awareness;
    const changes = vi.fn();
    awareness?.on('change', changes);

    act(() =>
      lastSocket().receive(
        message(MessageType.Awareness, (encoder) =>
          encoding.writeVarUint8Array(
            encoder,
            encodeAwarenessUpdate(collaborator, [collaborator.clientID])
          )
        )
      )
    );

    expect(changes).toHaveBeenCalledOnce();
    expect(awareness?.getStates().get(collaborator.clientID)).toEqual({
      user: COLLABORATOR,
    });
    collaborator.destroy();
    collaboratorDoc.destroy();
  });

  it('broadcasts the local user again when the same note is opened a second time', async () => {
    const first = connect({ userId: 'user-a' });
    await act(async () => vi.advanceTimersByTimeAsync(20));
    first.unmount();
    unmounts.splice(unmounts.indexOf(first.unmount), 1);

    const second = connect({ userId: 'user-a' });
    await act(async () => vi.advanceTimersByTimeAsync(20));

    expect(second.result.current.awareness?.getLocalState()?.['user']).toEqual(
      USER
    );
    expect(presenceOnServer(yDoc.clientID)?.['user']).toEqual(USER);
  });

  it('broadcasts the local user after a StrictMode double effect', async () => {
    const hook = connect({ userId: 'user-a' }, { reactStrictMode: true });
    await act(async () => vi.advanceTimersByTimeAsync(20));

    expect(hook.result.current.awareness?.getLocalState()?.['user']).toEqual(
      USER
    );
    expect(presenceOnServer(yDoc.clientID)?.['user']).toEqual(USER);
  });
});

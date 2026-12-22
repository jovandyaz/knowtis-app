import {
  createAuthStore,
  createTokenStorage,
  type AuthStoreInstance,
  type TokenStorage,
} from '@jovandyaz/auth-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  classifyRefreshFailure,
  httpClient,
  type RefreshTokenVault,
} from '@knowtis/api-client';

import { initAnonymousSession } from '../anonymous-session';
import { createAuthApiAdapter } from '../auth-api-adapter';
import { ANON_STORAGE_KEY } from '../constants';

interface Reply {
  status: number;
  body?: unknown;
}

interface SentRequest {
  path: string;
  body: Record<string, unknown>;
}

const CREDENTIALS = { email: 'a@b.com', name: 'Test', password: 'pass' };
const REGISTERED = {
  id: 'user-1',
  email: 'a@b.com',
  name: 'Test',
  avatarUrl: null,
};
const GUEST = { ...REGISTERED, id: 'guest-1', email: '', isAnonymous: true };

const OPENED: Reply = {
  status: 200,
  body: {
    user: REGISTERED,
    tokens: { accessToken: 'login-at', refreshToken: 'login-rt' },
  },
};
const ROTATED: Reply = {
  status: 200,
  body: { accessToken: 'rotated-at', refreshToken: 'rotated-rt' },
};
const GUEST_CREATED: Reply = {
  status: 201,
  body: {
    user: { id: 'guest-2', name: 'Guest', isAnonymous: true },
    accessToken: 'guest-at',
    refreshToken: 'guest-rt',
  },
};
const REUSED: Reply = {
  status: 401,
  body: { message: 'Token reuse detected', code: 'TOKEN_REUSE_DETECTED' },
};
const UNAUTHORIZED: Reply = { status: 401, body: { message: 'Unauthorized' } };
const NO_CONTENT: Reply = { status: 204 };

function createStatefulVault(stored: string | null) {
  let token = stored;
  return {
    read: vi.fn<RefreshTokenVault['read']>(async () => token),
    write: vi.fn<RefreshTokenVault['write']>(async (next) => {
      token = next;
    }),
    clear: vi.fn<RefreshTokenVault['clear']>(async () => {
      token = null;
    }),
    stored: () => token,
  };
}

function createLockManager() {
  let queue: Promise<unknown> = Promise.resolve();
  return {
    request: (_name: string, task: () => Promise<unknown>) => {
      const run = queue.then(task);
      queue = run.catch(() => undefined);
      return run;
    },
  };
}

function createGate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open: () => open() };
}

function untilAborted(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason));
  });
}

function stubTimeouts() {
  const expirations: (() => void)[] = [];
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const controller = new AbortController();
    expirations.push(() =>
      controller.abort(new DOMException('signal timed out', 'TimeoutError'))
    );
    return controller.signal;
  });
  return async function expireRequest(index: number): Promise<void> {
    await vi.waitFor(() => expect(expirations.length).toBeGreaterThan(index));
    await letPendingWorkRun();
    expirations[index]?.();
  };
}

function letPendingWorkRun(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function setLocks(locks: unknown): void {
  Object.defineProperty(navigator, 'locks', {
    value: locks,
    configurable: true,
  });
}

let replies: Record<string, () => Reply | Promise<Reply>>;
let sent: SentRequest[];
let tokenStorage: TokenStorage;
let authStore: AuthStoreInstance;

function sentPaths(): string[] {
  return sent.map(({ path }) => path);
}

function bodiesSentTo(path: string): Record<string, unknown>[] {
  return sent
    .filter((request) => request.path === path)
    .map(({ body }) => body);
}

function createAdapter(refreshTokenVault: RefreshTokenVault) {
  return createAuthApiAdapter({
    httpClient,
    tokenStorage,
    authStore,
    refreshTokenVault,
    onSessionLost: () => undefined,
  });
}

beforeEach(() => {
  localStorage.clear();
  sent = [];
  replies = {
    '/auth/login': () => OPENED,
    '/auth/register': () => OPENED,
    '/auth/logout': () => NO_CONTENT,
    '/auth/refresh': () => ROTATED,
    '/auth/anonymous': () => GUEST_CREATED,
    '/notes': () => UNAUTHORIZED,
  };
  tokenStorage = createTokenStorage();
  authStore = createAuthStore({ tokenStorage, storageKey: 'test-auth' });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace('/api/v1', '');
    sent.push({
      path,
      body: init.body ? JSON.parse(init.body as string) : {},
    });
    const { status, body } = await Promise.race([
      replies[path](),
      untilAborted(init.signal),
    ]);
    return new Response(body ? JSON.stringify(body) : null, { status });
  });
});

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setLocks(undefined);
});

describe.each([
  ['with the Web Locks API', createLockManager],
  ['without the Web Locks API', () => undefined],
])('one owner of the native session %s', (_label, createLocks) => {
  beforeEach(() => {
    setLocks(createLocks());
  });

  it('leaves the vault empty when a logout races a refresh', async () => {
    const vault = createStatefulVault('stored-rt');
    const adapter = createAdapter(vault);
    const gate = createGate();
    replies['/auth/refresh'] = () => gate.opened.then(() => ROTATED);

    const refresh = adapter.refreshToken();
    const logout = adapter.logout();
    await letPendingWorkRun();
    gate.open();
    await Promise.all([refresh, logout]);

    expect(vault.stored()).toBeNull();
    expect(tokenStorage.getAccessToken()).toBeNull();
    expect(bodiesSentTo('/auth/logout')).toEqual([
      { refreshToken: 'rotated-rt' },
    ]);
  });

  it('refreshes nothing for a session whose logout it waited for', async () => {
    const vault = createStatefulVault('stored-rt');
    const adapter = createAdapter(vault);
    const gate = createGate();
    replies['/auth/logout'] = () => gate.opened.then(() => NO_CONTENT);

    const logout = adapter.logout();
    const refresh = adapter.refreshToken().catch((error: unknown) => error);
    await letPendingWorkRun();
    gate.open();
    await logout;

    expect(classifyRefreshFailure(await refresh)).toBe('unavailable');
    expect(sentPaths()).toEqual(['/auth/logout']);
    expect(vault.stored()).toBeNull();
  });

  it('keeps the token of a login that races a refresh', async () => {
    const vault = createStatefulVault('stored-rt');
    const adapter = createAdapter(vault);
    const gate = createGate();
    replies['/auth/refresh'] = () => gate.opened.then(() => ROTATED);

    const refresh = adapter.refreshToken();
    const login = adapter.login(CREDENTIALS);
    await letPendingWorkRun();
    gate.open();
    await Promise.all([refresh, login]);

    expect(vault.stored()).toBe('login-rt');
    expect(tokenStorage.getAccessToken()).toBe('login-at');
  });

  it('keeps a login made while the refresh of the previous account is refused', async () => {
    authStore.getState().setUser(REGISTERED);
    const vault = createStatefulVault('stored-rt');
    const adapter = createAdapter(vault);
    const gate = createGate();
    replies['/auth/refresh'] = () => gate.opened.then(() => REUSED);

    const request = httpClient.get('/notes').catch((error: unknown) => error);
    await vi.waitFor(() => expect(sentPaths()).toContain('/auth/refresh'));
    const login = adapter.login(CREDENTIALS);
    await letPendingWorkRun();
    gate.open();
    await Promise.all([request, login]);
    await letPendingWorkRun();

    expect(vault.stored()).toBe('login-rt');
    expect(tokenStorage.getAccessToken()).toBe('login-at');
    expect(sentPaths()).not.toContain('/auth/logout');
  });

  it.each(['login', 'register'] as const)(
    'creates no guest over a %s that finished first',
    async (action) => {
      authStore.getState().setUser(GUEST);
      const vault = createStatefulVault('stored-rt');
      const adapter = createAdapter(vault);
      const gate = createGate();
      replies['/auth/refresh'] = () => gate.opened.then(() => REUSED);

      const request = httpClient.get('/notes').catch((error: unknown) => error);
      await vi.waitFor(() => expect(sentPaths()).toContain('/auth/refresh'));
      const signIn = adapter[action](CREDENTIALS);
      await letPendingWorkRun();
      gate.open();
      await signIn;

      expect(classifyRefreshFailure(await request)).toBe('unavailable');
      expect(sentPaths()).not.toContain('/auth/anonymous');
      expect(vault.stored()).toBe('login-rt');
      expect(tokenStorage.getAccessToken()).toBe('login-at');
    }
  );

  it('creates one guest when two first boots overlap', async () => {
    const vault = createStatefulVault(null);

    await Promise.all([
      initAnonymousSession(tokenStorage, authStore, vault),
      initAnonymousSession(tokenStorage, authStore, vault),
    ]);

    expect(bodiesSentTo('/auth/anonymous')).toHaveLength(1);
    expect(vault.stored()).toBe('guest-rt');
    expect(authStore.getState().user?.id).toBe('guest-2');
  });

  it('finishes a boot that exchanges a legacy guest marker', async () => {
    localStorage.setItem(
      ANON_STORAGE_KEY,
      JSON.stringify({
        userId: 'guest-2',
        accessToken: 'legacy-jwt',
        expiresAt: Date.now() + 60_000,
      })
    );
    const vault = createStatefulVault(null);

    await initAnonymousSession(tokenStorage, authStore, vault);

    expect(bodiesSentTo('/auth/anonymous')).toEqual([
      { anonymousToken: 'legacy-jwt' },
    ]);
    expect(vault.stored()).toBe('guest-rt');
  });
});

describe('a server that never answers', () => {
  const never = () => new Promise<Reply>(() => undefined);

  it('signs out once the refresh it waits for and its own request time out', async () => {
    const expireRequest = stubTimeouts();
    const vault = createStatefulVault('stored-rt');
    const adapter = createAdapter(vault);
    replies['/auth/refresh'] = never;
    replies['/auth/logout'] = never;

    const refresh = adapter.refreshToken().catch((error: unknown) => error);
    const logout = adapter.logout();
    await expireRequest(0);
    await expireRequest(1);

    await expect(logout).resolves.toBeUndefined();
    expect(classifyRefreshFailure(await refresh)).toBe('unavailable');
    expect(vault.stored()).toBeNull();
  });

  it.each(['login', 'register'] as const)(
    'fails a %s that times out and frees the next operation',
    async (action) => {
      const expireRequest = stubTimeouts();
      const vault = createStatefulVault('stored-rt');
      const adapter = createAdapter(vault);
      replies[`/auth/${action}`] = never;

      const signIn = adapter[action](CREDENTIALS);
      const logout = adapter.logout();
      await Promise.all([
        expect(signIn).rejects.toMatchObject({ status: 0 }),
        expireRequest(0),
      ]);
      await logout;

      expect(bodiesSentTo('/auth/logout')).toEqual([
        { refreshToken: 'stored-rt' },
      ]);
    }
  );

  it('ends a first boot whose guest is never created', async () => {
    const expireRequest = stubTimeouts();
    replies['/auth/anonymous'] = never;

    const boot = initAnonymousSession(
      tokenStorage,
      authStore,
      createStatefulVault(null)
    );
    await expireRequest(0);
    await boot;

    expect(authStore.getState().isLoading).toBe(false);
    expect(authStore.getState().user).toBeNull();
  });
});

describe('a logout that left its token in the vault', () => {
  it.each(['login', 'guest'] as const)(
    'is covered by the next %s, which replaces the token',
    async (next) => {
      const vault = createStatefulVault('stored-rt');
      const adapter = createAdapter(vault);
      vault.clear.mockRejectedValueOnce(new Error('Keychain error -25308'));

      await adapter.logout();
      expect(vault.stored()).toBe('stored-rt');
      replies['/auth/refresh'] = () => REUSED;
      await (next === 'login'
        ? adapter.login(CREDENTIALS)
        : initAnonymousSession(tokenStorage, authStore, vault));

      expect(vault.stored()).toBe(`${next}-rt`);
    }
  );
});

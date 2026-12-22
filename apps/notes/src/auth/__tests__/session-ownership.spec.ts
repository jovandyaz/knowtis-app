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

import { getAnonymousUserId, initAnonymousSession } from '../anonymous-session';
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
const UNAVAILABLE: Reply = {
  status: 503,
  body: { message: 'Internal server error' },
};
const PROXY_REFUSAL: Reply = { status: 403, body: '<html>Forbidden</html>' };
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

function markGuest(userId: string): void {
  localStorage.setItem(
    ANON_STORAGE_KEY,
    JSON.stringify({ userId, expiresAt: Date.now() + 60_000 })
  );
}

function sentPaths(): string[] {
  return sent.map(({ path }) => path);
}

function bodiesSentTo(path: string): Record<string, unknown>[] {
  return sent
    .filter((request) => request.path === path)
    .map(({ body }) => body);
}

function createAdapter(refreshTokenVault: RefreshTokenVault | undefined) {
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
    authStore.getState().setUser(REGISTERED);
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

  it('keeps the user of a login that finished while the boot read the old profile', async () => {
    const gate = createGate();
    replies['/auth/me'] = () =>
      gate.opened.then(() => ({ status: 200, body: { user: GUEST } }));

    const boot = initAnonymousSession(
      tokenStorage,
      authStore,
      createStatefulVault('stored-rt')
    );
    await vi.waitFor(() => expect(sentPaths()).toContain('/auth/me'));
    authStore.getState().setUser(REGISTERED);
    gate.open();
    await boot;

    expect(authStore.getState().user?.id).toBe('user-1');
    expect(getAnonymousUserId()).toBeNull();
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
      authStore.getState().setUser(REGISTERED);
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

describe('a guest whose session was not restored at boot', () => {
  let vault: ReturnType<typeof createStatefulVault>;

  beforeEach(async () => {
    markGuest('guest-1');
    vault = createStatefulVault('stored-rt');
    replies['/auth/refresh'] = () => UNAVAILABLE;
    await initAnonymousSession(tokenStorage, authStore, vault);
    sent = [];
  });

  it.each(['login', 'register'] as const)(
    'refreshes before the %s, so the notes move to the account',
    async (action) => {
      replies['/auth/refresh'] = () => ROTATED;

      await createAdapter(vault)[action](CREDENTIALS);

      expect(sentPaths()).toEqual(['/auth/refresh', `/auth/${action}`]);
      expect(bodiesSentTo(`/auth/${action}`)).toEqual([
        {
          ...CREDENTIALS,
          anonymousUserId: 'guest-1',
          anonymousToken: 'rotated-at',
        },
      ]);
      expect(vault.stored()).toBe('login-rt');
    }
  );

  it.each([
    ['the API is down', UNAVAILABLE, { status: 503 }],
    ['a proxy refuses it', PROXY_REFUSAL, { cause: { status: 403 } }],
  ])(
    'fails the login and keeps the guest when %s',
    async (_label, reply, failure) => {
      replies['/auth/refresh'] = () => reply;

      await expect(
        createAdapter(vault).login(CREDENTIALS)
      ).rejects.toMatchObject(failure);

      expect(sentPaths()).toEqual(['/auth/refresh']);
      expect(vault.stored()).toBe('stored-rt');
      expect(getAnonymousUserId()).toBe('guest-1');
    }
  );

  it('logs in without the notes once the API rejects the guest', async () => {
    replies['/auth/refresh'] = () => REUSED;

    await createAdapter(vault).login(CREDENTIALS);

    expect(bodiesSentTo('/auth/login')).toEqual([CREDENTIALS]);
    expect(vault.stored()).toBe('login-rt');
  });

  it('claims no guest for a registered user with a leftover marker', async () => {
    authStore.getState().setUser(REGISTERED);

    await createAdapter(vault).login(CREDENTIALS);

    expect(sentPaths()).toEqual(['/auth/login']);
    expect(bodiesSentTo('/auth/login')).toEqual([CREDENTIALS]);
  });

  it('refreshes with the cookie on the web', async () => {
    replies['/auth/refresh'] = () => ({
      status: 200,
      body: { accessToken: 'rotated-at' },
    });

    await createAdapter(undefined).login(CREDENTIALS);

    expect(bodiesSentTo('/auth/refresh')).toEqual([{}]);
    expect(bodiesSentTo('/auth/login')).toEqual([
      expect.objectContaining({ anonymousToken: 'rotated-at' }),
    ]);
  });

  it('creates no guest at a boot whose refresh a proxy refuses', async () => {
    replies['/auth/refresh'] = () => PROXY_REFUSAL;

    await initAnonymousSession(tokenStorage, authStore, vault);

    expect(sentPaths()).toEqual(['/auth/refresh']);
    expect(vault.stored()).toBe('stored-rt');
    expect(getAnonymousUserId()).toBe('guest-1');
  });
});

describe('a guest whose login the API refuses', () => {
  let vault: ReturnType<typeof createStatefulVault>;

  beforeEach(() => {
    markGuest('guest-1');
    authStore.getState().setUser(GUEST);
    tokenStorage.setAccessToken('guest-1-at');
    vault = createStatefulVault('stored-rt');
  });

  it.each([
    ['login', { status: 503 }],
    ['register', { name: 'NotesNotMovedError', cause: { status: 503 } }],
  ] as const)(
    'keeps its credential after a %s whose notes could not move, and sends it once',
    async (action, failure) => {
      replies[`/auth/${action}`] = () => UNAVAILABLE;

      await expect(
        createAdapter(vault)[action](CREDENTIALS)
      ).rejects.toMatchObject(failure);

      expect(sentPaths()).toEqual([`/auth/${action}`]);
      expect(vault.stored()).toBe('stored-rt');
      expect(tokenStorage.getAccessToken()).toBe('guest-1-at');
      expect(getAnonymousUserId()).toBe('guest-1');
    }
  );

  it.each([
    [
      'the refresh before it failed',
      () => {
        tokenStorage.clearTokens();
        replies['/auth/refresh'] = () => UNAVAILABLE;
      },
    ],
    [
      'no notes were waiting',
      () => {
        localStorage.clear();
        authStore.getState().logout();
        vault = createStatefulVault(null);
        replies['/auth/register'] = () => UNAVAILABLE;
      },
    ],
  ])(
    'claims no account for a register refused when %s',
    async (_l, arrange) => {
      arrange();

      await expect(
        createAdapter(vault).register(CREDENTIALS)
      ).rejects.toMatchObject({ name: 'ApiClientError', status: 503 });
    }
  );

  it('becomes a new guest, once, when the refused login had already moved the notes', async () => {
    const adapter = createAdapter(vault);
    replies['/auth/login'] = () => ({
      status: 401,
      body: { message: 'Invalid credentials', code: 'INVALID_CREDENTIALS' },
    });
    replies['/auth/refresh'] = () => REUSED;
    replies['/notes'] = () =>
      tokenStorage.getAccessToken() === 'guest-at'
        ? { status: 200, body: [] }
        : UNAUTHORIZED;

    await expect(adapter.login(CREDENTIALS)).rejects.toMatchObject({
      status: 401,
    });
    await expect(httpClient.get('/notes')).resolves.toEqual([]);
    await expect(httpClient.get('/notes')).resolves.toEqual([]);

    expect(sentPaths()).toEqual([
      '/auth/login',
      '/notes',
      '/auth/refresh',
      '/auth/anonymous',
      '/notes',
      '/notes',
    ]);
    expect(vault.stored()).toBe('guest-rt');
    expect(getAnonymousUserId()).toBe('guest-2');
  });
});

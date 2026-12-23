import { accessTokenFor } from '@/test/access-token';
import { refuseStorage } from '@/test/refuse-storage';
import {
  createAuthStore,
  createTokenStorage,
  readPersistedAuth,
  type AuthApiAdapter,
  type AuthStoreInstance,
  type AuthUserProfile,
  type TokenStorage,
} from '@jovandyaz/auth-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  classifyRefreshFailure,
  httpClient,
  isClientError,
  isSignOutRequested,
  settleSignOut,
  type RefreshTokenVault,
} from '@knowtis/api-client';
import { safeLocalStorage } from '@knowtis/shared-util';

import { getAnonymousUserId } from '../anonymous-identity';
import { initAnonymousSession } from '../anonymous-session';
import { createAuthApiAdapter } from '../auth-api-adapter';
import { ANON_STORAGE_KEY, AUTH_STORAGE_KEY } from '../constants';
import { performSessionLogout } from '../perform-session-logout';

const reloadApp = vi.hoisted(() => vi.fn());

vi.mock('../reload-app', () => ({ reloadApp }));

interface Reply {
  status: number;
  body?: unknown;
}

interface SentRequest {
  path: string;
  body: Record<string, unknown>;
  signal: AbortSignal | null | undefined;
  keepalive: boolean | undefined;
}

const CREDENTIALS = { email: 'a@b.com', name: 'Test', password: 'pass' };
const REGISTERED = {
  id: 'user-1',
  email: 'a@b.com',
  name: 'Test',
  avatarUrl: null,
};
const GUEST = { ...REGISTERED, id: 'guest-1', email: '', isAnonymous: true };

const LOGIN_AT = accessTokenFor('user-1', 'login');
const GUEST_AT = accessTokenFor('guest-1', 'rotated');
const GUEST_3_AT = accessTokenFor('guest-3', 'rotated');
const NEW_GUEST_AT = accessTokenFor('guest-2', 'created');

const OPENED: Reply = {
  status: 200,
  body: {
    user: REGISTERED,
    tokens: { accessToken: LOGIN_AT, refreshToken: 'login-rt' },
  },
};
const GUEST_CREATED: Reply = {
  status: 201,
  body: {
    user: { id: 'guest-2', name: 'Guest', isAnonymous: true },
    accessToken: NEW_GUEST_AT,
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
const THROTTLED: Reply = { status: 429, body: { message: 'Slow down' } };
const NO_CONTENT: Reply = { status: 204 };

function rotatedFor(userId: string): Reply {
  return {
    status: 200,
    body: {
      accessToken: accessTokenFor(userId, 'rotated'),
      refreshToken: 'rotated-rt',
    },
  };
}

function profileOf(user: AuthUserProfile): Reply {
  return { status: 200, body: { user } };
}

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

const openGates: (() => void)[] = [];

function createGate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  openGates.push(() => open());
  return { opened, open: () => open() };
}

function neverAnswer(): Promise<Reply> {
  return createGate().opened.then(() => UNAVAILABLE);
}

function untilAborted(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason));
  });
}

function stubTimeouts() {
  const limits = new Map<AbortSignal, { ms: number; expire: () => void }>();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    limits.set(controller.signal, {
      ms,
      expire: () =>
        controller.abort(new DOMException('signal timed out', 'TimeoutError')),
    });
    return controller.signal;
  });
  function limitOf(path: string) {
    const signal = sent.findLast((request) => request.path === path)?.signal;
    return signal ? limits.get(signal) : undefined;
  }
  return {
    msOf: (path: string) => limitOf(path)?.ms,
    async expire(path: string): Promise<void> {
      await vi.waitFor(() => expect(sentPaths()).toContain(path));
      limitOf(path)?.expire();
    },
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

function persistedUserId(): unknown {
  return readPersistedAuth(AUTH_STORAGE_KEY)?.user?.['id'];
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
  const adapter: AuthApiAdapter = createAuthApiAdapter({
    httpClient,
    tokenStorage,
    authStore,
    refreshTokenVault,
    onSessionLost: () => {
      void performSessionLogout({ authApi: adapter, authStore });
    },
  });
  return adapter;
}

beforeEach(() => {
  localStorage.clear();
  sent = [];
  replies = {
    '/auth/login': () => OPENED,
    '/auth/register': () => OPENED,
    '/auth/logout': () => NO_CONTENT,
    '/auth/refresh': () => rotatedFor('guest-1'),
    '/auth/me': () => profileOf(GUEST),
    '/auth/anonymous': () => GUEST_CREATED,
    '/notes': () => UNAUTHORIZED,
  };
  tokenStorage = createTokenStorage();
  authStore = createAuthStore({
    tokenStorage,
    storageKey: AUTH_STORAGE_KEY,
    storage: safeLocalStorage,
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace('/api/v1', '');
    sent.push({
      path,
      body: init.body ? JSON.parse(init.body as string) : {},
      signal: init.signal,
      keepalive: init.keepalive,
    });
    const { status, body } = await Promise.race([
      replies[path](),
      untilAborted(init.signal),
    ]);
    return new Response(body ? JSON.stringify(body) : null, { status });
  });
});

afterEach(async () => {
  openGates.splice(0).forEach((open) => open());
  await letPendingWorkRun();
  reloadApp.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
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
    authStore.getState().setUser(REGISTERED);
    const vault = createStatefulVault('stored-rt');
    const adapter = createAdapter(vault);
    const gate = createGate();
    replies['/auth/refresh'] = () =>
      gate.opened.then(() => rotatedFor('user-1'));

    const refresh = adapter.refreshToken().catch((error: unknown) => error);
    await vi.waitFor(() => expect(sentPaths()).toEqual(['/auth/refresh']));
    const logout = adapter.logout();
    gate.open();
    await logout;

    expect(classifyRefreshFailure(await refresh)).toBe('unavailable');
    expect(vault.stored()).toBeNull();
    expect(tokenStorage.getAccessToken()).toBeNull();
    expect(bodiesSentTo('/auth/logout')).toEqual([
      { refreshToken: 'rotated-rt' },
    ]);
  });

  it('sends no refresh that still waits when the user signs out, and revokes the session', async () => {
    authStore.getState().setUser(REGISTERED);
    const vault = createStatefulVault('stored-rt');
    const adapter = createAdapter(vault);

    const refresh = adapter.refreshToken().catch((error: unknown) => error);
    await adapter.logout();

    expect(classifyRefreshFailure(await refresh)).toBe('rejected');
    expect(vault.stored()).toBeNull();
    expect(sentPaths()).toEqual(['/auth/logout']);
    expect(bodiesSentTo('/auth/logout')).toEqual([
      { refreshToken: 'stored-rt' },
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
    replies['/auth/refresh'] = () =>
      gate.opened.then(() => rotatedFor('user-1'));

    const refresh = adapter.refreshToken();
    const login = adapter.login(CREDENTIALS);
    await letPendingWorkRun();
    gate.open();
    await Promise.all([refresh, login]);

    expect(vault.stored()).toBe('login-rt');
    expect(tokenStorage.getAccessToken()).toBe(LOGIN_AT);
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
    expect(tokenStorage.getAccessToken()).toBe(LOGIN_AT);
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
      expect(tokenStorage.getAccessToken()).toBe(LOGIN_AT);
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

  it('keeps the user of a login that starts while the boot reads the old profile', async () => {
    const vault = createStatefulVault('stored-rt');
    const gate = createGate();
    replies['/auth/me'] = () => gate.opened.then(() => profileOf(GUEST));

    const boot = initAnonymousSession(tokenStorage, authStore, vault);
    await vi.waitFor(() => expect(sentPaths()).toContain('/auth/me'));
    const login = createAdapter(vault).login(CREDENTIALS);
    await letPendingWorkRun();
    gate.open();
    await Promise.all([boot, login]);

    expect(authStore.getState().user?.id).toBe('user-1');
    expect(getAnonymousUserId()).toBeNull();
    expect(bodiesSentTo('/auth/login')).toEqual([
      { ...CREDENTIALS, anonymousUserId: 'guest-1', anonymousToken: GUEST_AT },
    ]);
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
  it('signs out once the refresh ahead times out, whatever its own request does', async () => {
    authStore.getState().setUser(REGISTERED);
    const limits = stubTimeouts();
    const vault = createStatefulVault('stored-rt');
    const adapter = createAdapter(vault);
    replies['/auth/refresh'] = neverAnswer;
    replies['/auth/logout'] = neverAnswer;

    const refresh = adapter.refreshToken().catch((error: unknown) => error);
    await vi.waitFor(() => expect(sentPaths()).toEqual(['/auth/refresh']));
    const logout = adapter.logout();
    await limits.expire('/auth/refresh');
    await limits.expire('/auth/logout');

    await expect(logout).resolves.toBeUndefined();
    expect(classifyRefreshFailure(await refresh)).toBe('unavailable');
    expect(vault.stored()).toBeNull();
    expect(limits.msOf('/auth/refresh')).toBe(30_000);
    expect(limits.msOf('/auth/logout')).toBe(10_000);
  });

  it.each(['login', 'register'] as const)(
    'fails a %s that times out and frees the next operation',
    async (action) => {
      authStore.getState().setUser(REGISTERED);
      const limits = stubTimeouts();
      const vault = createStatefulVault('stored-rt');
      const adapter = createAdapter(vault);
      replies[`/auth/${action}`] = neverAnswer;

      const signIn = adapter[action](CREDENTIALS);
      const logout = adapter.logout();
      await Promise.all([
        expect(signIn).rejects.toMatchObject({ status: 0 }),
        limits.expire(`/auth/${action}`),
      ]);
      await logout;

      expect(bodiesSentTo('/auth/logout')).toEqual([
        { refreshToken: 'stored-rt' },
      ]);
    }
  );

  it('ends a first boot whose guest is never created', async () => {
    const limits = stubTimeouts();
    replies['/auth/anonymous'] = neverAnswer;

    const boot = initAnonymousSession(
      tokenStorage,
      authStore,
      createStatefulVault(null)
    );
    await limits.expire('/auth/anonymous');
    await boot;

    expect(authStore.getState().isLoading).toBe(false);
    expect(authStore.getState().user).toBeNull();
  });

  it.each(['login', 'register'] as const)(
    'gives every request of a %s the same deadline',
    async (action) => {
      const limits = stubTimeouts();

      await createAdapter(createStatefulVault('stored-rt'))[action](
        CREDENTIALS
      );

      expect(sentPaths()).toEqual([
        '/auth/refresh',
        '/auth/me',
        `/auth/${action}`,
      ]);
      expect(new Set(sent.map(({ signal }) => signal)).size).toBe(1);
      expect(limits.msOf(`/auth/${action}`)).toBe(30_000);
    }
  );

  it('gives every request of a boot the same deadline', async () => {
    const limits = stubTimeouts();
    replies['/auth/refresh'] = () => REUSED;

    await initAnonymousSession(
      tokenStorage,
      authStore,
      createStatefulVault('stored-rt')
    );

    expect(sentPaths()).toEqual(['/auth/refresh', '/auth/anonymous']);
    expect(new Set(sent.map(({ signal }) => signal)).size).toBe(1);
    expect(limits.msOf('/auth/anonymous')).toBe(30_000);
  });
});

describe('a logout', () => {
  beforeEach(() => {
    authStore.getState().setUser(REGISTERED);
    tokenStorage.setAccessToken(LOGIN_AT);
  });

  it('forgets the token before it asks the server to revoke it', async () => {
    const vault = createStatefulVault('stored-rt');
    let left: (string | null)[] = [];
    replies['/auth/logout'] = () => {
      left = [vault.stored(), tokenStorage.getAccessToken()];
      return NO_CONTENT;
    };

    await createAdapter(vault).logout();

    expect(left).toEqual([null, null]);
    expect(bodiesSentTo('/auth/logout')).toEqual([
      { refreshToken: 'stored-rt' },
    ]);
  });

  it.each([
    ['the server answers', (answer: () => void) => answer()],
    [
      '10 seconds pass without an answer',
      (_answer: () => void, limits: ReturnType<typeof stubTimeouts>) =>
        limits.expire('/auth/logout'),
    ],
  ])('lets the page go only once %s', async (_label, finish) => {
    const limits = stubTimeouts();
    const gate = createGate();
    const redirect = vi.fn();
    replies['/auth/logout'] = () => gate.opened.then(() => NO_CONTENT);

    const leaving = performSessionLogout({
      authApi: createAdapter(undefined),
      authStore,
      redirect,
    });
    expect(authStore.getState().user).toBeNull();
    await vi.waitFor(() => expect(sentPaths()).toEqual(['/auth/logout']));
    await letPendingWorkRun();
    expect(redirect).not.toHaveBeenCalled();
    expect(limits.msOf('/auth/logout')).toBe(10_000);
    await finish(gate.open, limits);
    await leaving;

    expect(redirect).toHaveBeenCalledOnce();
  });

  it('sends a revoke without keepalive, which browsers would not abort', async () => {
    await createAdapter(undefined).logout();

    expect(sent).toEqual([
      expect.objectContaining({ path: '/auth/logout', keepalive: undefined }),
    ]);
  });

  it('ends the session when the browser refuses the Web Lock', async () => {
    setLocks({
      request: () =>
        Promise.reject(new DOMException('Lock stolen', 'AbortError')),
    });
    const vault = createStatefulVault('stored-rt');

    await expect(createAdapter(vault).logout()).resolves.toBeUndefined();

    expect(vault.stored()).toBeNull();
    expect(sentPaths()).toEqual(['/auth/logout']);
  });

  it.each([
    ['on the web', undefined],
    ['on native', 'stored-rt'],
  ])('lets a guest start afterwards %s', async (_label, stored) => {
    const vault = stored ? createStatefulVault(stored) : undefined;

    await performSessionLogout({ authApi: createAdapter(vault), authStore });
    await initAnonymousSession(tokenStorage, authStore, vault);

    expect(sentPaths()).toEqual(['/auth/logout', '/auth/anonymous']);
    expect(authStore.getState().user?.id).toBe('guest-2');
    expect(tokenStorage.getAccessToken()).toBe(NEW_GUEST_AT);
  });

  it.each([
    ['answers', '/auth/refresh', () => rotatedFor('user-1')],
    ['reads who it belongs to', '/auth/me', () => profileOf(REGISTERED)],
  ])(
    'is not undone by a refresh that %s after it',
    async (_label, path, reply) => {
      const gate = createGate();
      replies['/auth/refresh'] = () => rotatedFor('user-9');
      replies[path] = () => gate.opened.then(reply);
      const adapter = createAdapter(undefined);

      const refresh = adapter.refreshToken().catch((error: unknown) => error);
      await vi.waitFor(() => expect(sentPaths()).toContain(path));
      const logout = performSessionLogout({ authApi: adapter, authStore });
      gate.open();
      await logout;

      expect(classifyRefreshFailure(await refresh)).toBe('unavailable');
      expect(authStore.getState().user).toBeNull();
      expect(tokenStorage.getAccessToken()).toBeNull();
      expect(sentPaths()).toContain('/auth/logout');
    }
  );

  it.each([
    ['the server cleared the cookie', undefined, NO_CONTENT, false],
    ['the server kept the cookie', undefined, UNAVAILABLE, true],
    ['only the phone deleted its token', 'deletes', UNAVAILABLE, false],
    ['the phone kept its token', 'refuses', NO_CONTENT, true],
  ])(
    'stays requested only while this device holds the credential: %s',
    async (_label, keychain, answer, isStillRequested) => {
      const vault = keychain ? createStatefulVault('stored-rt') : undefined;
      if (keychain === 'refuses') {
        vault?.clear.mockRejectedValue(new Error('Keychain error -25308'));
      }
      replies['/auth/logout'] = () => answer;

      await createAdapter(vault).logout();

      expect(isSignOutRequested()).toBe(isStillRequested);
    }
  );

  it('is not undone by the running refresh of a tab where nobody is signed in', async () => {
    const gate = createGate();
    replies['/auth/refresh'] = () =>
      gate.opened.then(() => rotatedFor('user-1'));
    replies['/auth/me'] = () => profileOf(REGISTERED);
    const adapter = createAdapter(undefined);
    tokenStorage = createTokenStorage();
    authStore = createAuthStore({ tokenStorage, storageKey: 'nobody-yet' });

    const refresh = createAdapter(undefined)
      .refreshToken()
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(sentPaths()).toEqual(['/auth/refresh']));
    const logout = adapter.logout();
    gate.open();

    expect(classifyRefreshFailure(await refresh)).toBe('unavailable');
    expect(authStore.getState().user).toBeNull();
    await logout;
  });
});

it('gives no token to a guest who was signed out while the refresh ran', async () => {
  authStore.getState().setUser(GUEST);
  const gate = createGate();
  replies['/auth/refresh'] = () =>
    gate.opened.then(() => rotatedFor('guest-1'));
  const adapter = createAdapter(undefined);

  const refresh = adapter.refreshToken().catch((error: unknown) => error);
  await vi.waitFor(() => expect(sentPaths()).toEqual(['/auth/refresh']));
  await performSessionLogout({ authApi: adapter, authStore });
  gate.open();

  expect(classifyRefreshFailure(await refresh)).toBe('unavailable');
  expect(authStore.getState().user).toBeNull();
  expect(tokenStorage.hasTokens()).toBe(false);
});

describe('a web logout that did not end the session', () => {
  function reloadPage(): AuthApiAdapter {
    tokenStorage = createTokenStorage();
    authStore = createAuthStore({
      tokenStorage,
      storageKey: AUTH_STORAGE_KEY,
      storage: safeLocalStorage,
    });
    sent = [];
    return createAdapter(undefined);
  }

  beforeEach(async () => {
    authStore.getState().setUser(REGISTERED);
    tokenStorage.setAccessToken(LOGIN_AT);
    replies['/auth/logout'] = () => UNAVAILABLE;
    replies['/auth/refresh'] = () => rotatedFor('user-1');
    replies['/auth/me'] = () => profileOf(REGISTERED);
    await performSessionLogout({
      authApi: createAdapter(undefined),
      authStore,
    });
  });

  it('never signs that account in again', async () => {
    const error = await reloadPage()
      .refreshToken()
      .catch((failure: unknown) => failure);

    expect(classifyRefreshFailure(error)).toBe('rejected');
    expect(sent).toEqual([]);
    expect(authStore.getState().user).toBeNull();
  });

  it.each([
    ['login', (adapter: AuthApiAdapter) => adapter.login(CREDENTIALS)],
    ['register', (adapter: AuthApiAdapter) => adapter.register(CREDENTIALS)],
    ['guest', () => initAnonymousSession(tokenStorage, authStore)],
  ])('refreshes the session of the next %s', async (_label, open) => {
    const adapter = reloadPage();

    await open(adapter);
    replies['/auth/refresh'] = () =>
      rotatedFor(authStore.getState().user?.id ?? '');
    await adapter.refreshToken();

    expect(sentPaths().at(-1)).toBe('/auth/refresh');
    expect(tokenStorage.hasTokens()).toBe(true);
  });
});

describe('a logout that left its token in the vault', () => {
  it.each([
    ['login', 'login-rt'],
    ['guest', 'guest-rt'],
  ] as const)(
    'is covered by the next %s, which replaces the token',
    async (next, stored) => {
      const vault = createStatefulVault('stored-rt');
      const adapter = createAdapter(vault);
      vault.clear.mockRejectedValueOnce(new Error('Keychain error -25308'));

      await adapter.logout();
      expect(vault.stored()).toBe('stored-rt');
      replies['/auth/refresh'] = () => REUSED;
      await (next === 'login'
        ? adapter.login(CREDENTIALS)
        : initAnonymousSession(tokenStorage, authStore, vault));

      expect(vault.stored()).toBe(stored);
    }
  );
});

describe('a login in another tab', () => {
  const OTHER = { ...REGISTERED, id: 'user-2', email: 'b@b.com' };

  function signInElsewhere(user: AuthUserProfile): void {
    localStorage.setItem(
      AUTH_STORAGE_KEY,
      JSON.stringify({ state: { user, isAuthenticated: true }, version: 0 })
    );
    settleSignOut();
    localStorage.removeItem(ANON_STORAGE_KEY);
    if (user.isAnonymous) {
      markGuest(user.id);
    }
  }

  async function whileAnotherTabSignsIn(
    user: AuthUserProfile,
    start: () => Promise<unknown>
  ): Promise<unknown> {
    const gate = createGate();
    void navigator.locks.request('knowtis-auth-refresh', () => gate.opened);
    const waiting = start().catch((error: unknown) => error);
    await letPendingWorkRun();
    signInElsewhere(user);
    gate.open();
    return waiting;
  }

  beforeEach(() => {
    setLocks(createLockManager());
  });

  it.each([
    ['a guest', GUEST],
    ['an account', REGISTERED],
  ])('reloads a tab that still shows %s', async (_label, shown) => {
    authStore.getState().setUser(shown);
    tokenStorage.setAccessToken(accessTokenFor(shown.id));
    signInElsewhere(OTHER);
    replies['/auth/refresh'] = () => rotatedFor('user-2');
    replies['/auth/me'] = () => profileOf(OTHER);

    const refresh = createAdapter(undefined).refreshToken();

    expect(
      classifyRefreshFailure(await refresh.catch((error: unknown) => error))
    ).toBe('unavailable');
    expect(reloadApp).toHaveBeenCalledOnce();
    expect(authStore.getState().user?.id).toBe('user-2');
    expect(persistedUserId()).toBe('user-2');
    expect(tokenStorage.getAccessToken()).toBeNull();
  });

  it('follows the owner without a reload when the browser stores nothing', async () => {
    refuseStorage();
    authStore.getState().setUser(REGISTERED);
    replies['/auth/refresh'] = () => rotatedFor('user-2');
    replies['/auth/me'] = () => profileOf(OTHER);
    const adapter = createAdapter(undefined);

    await expect(adapter.refreshToken()).rejects.toThrow();
    await adapter.refreshToken();

    expect(reloadApp).not.toHaveBeenCalled();
    expect(authStore.getState().user?.id).toBe('user-2');
    expect(tokenStorage.getAccessToken()).toBe(
      accessTokenFor('user-2', 'rotated')
    );
  });

  it('keeps its cookie when this tab was about to replace a refused guest', async () => {
    authStore.getState().setUser(GUEST);
    createAdapter(undefined);
    const gate = createGate();
    replies['/auth/refresh'] = () => {
      void navigator.locks.request('knowtis-auth-refresh', () => gate.opened);
      return REUSED;
    };

    const request = httpClient.get('/notes').catch((error: unknown) => error);
    await vi.waitFor(() => expect(sentPaths()).toContain('/auth/refresh'));
    await letPendingWorkRun();
    signInElsewhere(OTHER);
    gate.open();

    expect(classifyRefreshFailure(await request)).toBe('unavailable');
    expect(sentPaths()).toEqual(['/notes', '/auth/refresh']);
    expect(reloadApp).toHaveBeenCalledOnce();
    expect(persistedUserId()).toBe('user-2');
  });

  it.each([
    ['another account', OTHER],
    ['the same account', REGISTERED],
  ])(
    'keeps its cookie when this tab was about to end a refused session, for %s',
    async (_label, user) => {
      authStore.getState().setUser(REGISTERED);
      createAdapter(undefined);
      const gate = createGate();
      replies['/auth/refresh'] = () => {
        void navigator.locks.request('knowtis-auth-refresh', () => gate.opened);
        return REUSED;
      };

      await httpClient.get('/notes').catch((error: unknown) => error);
      signInElsewhere(user);
      gate.open();
      await letPendingWorkRun();

      expect(sentPaths()).toEqual(['/notes', '/auth/refresh']);
    }
  );

  it('keeps its cookie when this tab waited to log out', async () => {
    authStore.getState().setUser(REGISTERED);
    const adapter = createAdapter(undefined);

    await whileAnotherTabSignsIn(OTHER, () =>
      performSessionLogout({ authApi: adapter, authStore })
    );

    expect(sent).toEqual([]);
  });

  it('opens a tab that waited to boot as that account', async () => {
    replies['/auth/refresh'] = () => rotatedFor('user-2');

    await whileAnotherTabSignsIn(OTHER, () =>
      initAnonymousSession(tokenStorage, authStore)
    );
    authStore.getState().setLoading(false);

    expect(sentPaths()).toEqual(['/auth/refresh']);
    expect(authStore.getState().user?.id).toBe('user-2');
    expect(persistedUserId()).toBe('user-2');
    expect(tokenStorage.hasTokens()).toBe(true);
    expect(reloadApp).not.toHaveBeenCalled();
  });

  it('opens a tab that read storage just before it as that account', async () => {
    signInElsewhere(OTHER);
    replies['/auth/refresh'] = () => rotatedFor('user-2');

    await initAnonymousSession(tokenStorage, authStore);

    expect(sentPaths()).toEqual(['/auth/refresh']);
    expect(authStore.getState().user?.id).toBe('user-2');
  });

  it.each([
    ['still persisted', () => undefined],
    ['overwritten by this tab', () => authStore.getState().setUser(GUEST)],
  ])(
    'keeps its cookie when a tab that shows a guest boots, %s',
    async (_label, overwrite) => {
      authStore.getState().setUser(GUEST);
      signInElsewhere(OTHER);
      overwrite();
      replies['/auth/refresh'] = () => rotatedFor('user-2');
      replies['/auth/me'] = () => profileOf(OTHER);

      await initAnonymousSession(tokenStorage, authStore);

      expect(sentPaths()).toEqual(['/auth/refresh', '/auth/me']);
      expect(persistedUserId()).toBe('user-2');
      expect(reloadApp).toHaveBeenCalledOnce();
    }
  );

  it('shares the guest that another tab created while this one waited to boot', async () => {
    await whileAnotherTabSignsIn(GUEST, () =>
      initAnonymousSession(tokenStorage, authStore)
    );

    expect(sentPaths()).toEqual(['/auth/refresh']);
    expect(authStore.getState().user?.id).toBe('guest-1');
    expect(reloadApp).not.toHaveBeenCalled();
  });

  it('is visible to the tab that waits for the lock', async () => {
    const login = createAdapter(undefined).login(CREDENTIALS);
    await letPendingWorkRun();
    const seen = await navigator.locks.request(
      'knowtis-auth-refresh',
      async () => persistedUserId()
    );
    await login;

    expect(seen).toBe('user-1');
  });
});

describe('a token that belongs to someone else than the stored guest', () => {
  beforeEach(() => {
    markGuest('guest-1');
    authStore.getState().setUser(GUEST);
  });

  it('opens the native app as the account it belongs to', async () => {
    const vault = createStatefulVault('stored-rt');
    replies['/auth/refresh'] = () => rotatedFor('user-1');
    replies['/auth/me'] = () => profileOf(REGISTERED);

    await initAnonymousSession(tokenStorage, authStore, vault);

    expect(authStore.getState().user).toEqual(REGISTERED);
    expect(getAnonymousUserId()).toBeNull();
    expect(tokenStorage.getAccessToken()).toBe(
      accessTokenFor('user-1', 'rotated')
    );
    expect(reloadApp).not.toHaveBeenCalled();
  });

  it.each([
    ['held in memory', () => tokenStorage.setAccessToken(GUEST_3_AT)],
    ['of a refresh', () => undefined],
  ])('proves the notes of the guest in the token %s', async (_label, hold) => {
    hold();
    replies['/auth/refresh'] = () => rotatedFor('guest-3');
    replies['/auth/me'] = () => profileOf({ ...GUEST, id: 'guest-3' });

    await createAdapter(createStatefulVault('stored-rt')).login(CREDENTIALS);

    expect(bodiesSentTo('/auth/login')).toEqual([
      {
        ...CREDENTIALS,
        anonymousUserId: 'guest-3',
        anonymousToken: GUEST_3_AT,
      },
    ]);
  });

  it('fails the login, without a second refresh, when nobody can say whose it is', async () => {
    replies['/auth/refresh'] = () => rotatedFor('guest-3');
    replies['/auth/me'] = () => UNAUTHORIZED;

    const error = await createAdapter(createStatefulVault('stored-rt'))
      .login(CREDENTIALS)
      .catch((failure: unknown) => failure);

    expect(isClientError(error)).toBe(false);
    expect(classifyRefreshFailure(error)).toBe('unavailable');
    expect(sentPaths()).toEqual(['/auth/refresh', '/auth/me']);
  });
});

describe('a guest who moves between pages', () => {
  it.each([
    ['on the web', undefined],
    ['on native', 'stored-rt'],
  ])('is refreshed once %s', async (_label, stored) => {
    markGuest('guest-1');
    const vault = stored ? createStatefulVault(stored) : undefined;

    await initAnonymousSession(tokenStorage, authStore, vault);
    await initAnonymousSession(tokenStorage, authStore, vault);

    expect(sentPaths()).toEqual(['/auth/refresh']);
  });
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
      replies['/auth/refresh'] = () => rotatedFor('guest-1');

      await createAdapter(vault)[action](CREDENTIALS);

      expect(sentPaths()).toEqual(['/auth/refresh', `/auth/${action}`]);
      expect(bodiesSentTo(`/auth/${action}`)).toEqual([
        {
          ...CREDENTIALS,
          anonymousUserId: 'guest-1',
          anonymousToken: GUEST_AT,
        },
      ]);
      expect(vault.stored()).toBe('login-rt');
    }
  );

  it.each([
    ['the API is down', UNAVAILABLE],
    ['the API throttles it', THROTTLED],
    ['a proxy refuses it', PROXY_REFUSAL],
  ])(
    'fails the login, blaming no credentials, and keeps the guest when %s',
    async (_label, reply) => {
      replies['/auth/refresh'] = () => reply;

      const error = await createAdapter(vault)
        .login(CREDENTIALS)
        .catch((failure: unknown) => failure);

      expect(isClientError(error)).toBe(false);
      expect(classifyRefreshFailure(error)).toBe('unavailable');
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
      body: { accessToken: GUEST_AT },
    });

    await createAdapter(undefined).login(CREDENTIALS);

    expect(bodiesSentTo('/auth/refresh')).toEqual([{}]);
    expect(bodiesSentTo('/auth/login')).toEqual([
      expect.objectContaining({ anonymousToken: GUEST_AT }),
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

describe('a web guest on screen without a valid marker', () => {
  function expireMarker(): void {
    localStorage.setItem(
      ANON_STORAGE_KEY,
      JSON.stringify({ userId: 'guest-1', expiresAt: Date.now() - 1_000 })
    );
  }

  it.each([
    ['login', 'the browser stores nothing', refuseStorage],
    ['register', 'the browser stores nothing', refuseStorage],
    ['login', 'it expired', expireMarker],
    ['register', 'it expired', expireMarker],
  ] as const)(
    'takes the notes to the account at the %s when %s',
    async (action, _label, loseMarker) => {
      loseMarker();
      authStore.getState().setUser(GUEST);
      tokenStorage.setAccessToken(GUEST_AT);

      await createAdapter(undefined)[action](CREDENTIALS);

      expect(bodiesSentTo(`/auth/${action}`)).toEqual([
        {
          ...CREDENTIALS,
          anonymousUserId: 'guest-1',
          anonymousToken: GUEST_AT,
        },
      ]);
    }
  );
});

describe('a guest whose login the API refuses', () => {
  let vault: ReturnType<typeof createStatefulVault>;

  beforeEach(() => {
    markGuest('guest-1');
    authStore.getState().setUser(GUEST);
    tokenStorage.setAccessToken(GUEST_AT);
    vault = createStatefulVault('stored-rt');
  });

  it.each(['login', 'register'] as const)(
    'keeps its credential after a %s whose notes could not move, and sends it once',
    async (action) => {
      replies[`/auth/${action}`] = () => UNAVAILABLE;

      await expect(
        createAdapter(vault)[action](CREDENTIALS)
      ).rejects.toMatchObject({ name: 'ApiClientError', status: 503 });

      expect(sentPaths()).toEqual([`/auth/${action}`]);
      expect(vault.stored()).toBe('stored-rt');
      expect(tokenStorage.getAccessToken()).toBe(GUEST_AT);
      expect(getAnonymousUserId()).toBe('guest-1');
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
      tokenStorage.getAccessToken() === NEW_GUEST_AT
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

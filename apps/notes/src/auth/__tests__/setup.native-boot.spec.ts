import { AsyncLocalStorage } from 'node:async_hooks';

import { accessTokenFor } from '@/test/access-token';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { ANON_STORAGE_KEY } from '../constants';

const KEYCHAIN_KEY = 'knowtis.refresh_token';
const LAUNCH_KEY = 'knowtis-launched';
const WARM_UP_TIMEOUT_MS = 60_000;

const device = vi.hoisted(() => {
  const state = {
    keychain: new Map<string, string>(),
    preferences: new Map<string, string>(),
    keychainRefusesDeletes: false,
    preferencesRefuseDeletes: false,
    preferencesRefuseWrites: false,
    diesAt: '',
    isDead: false,
  };

  async function dieIfAt(moment: string): Promise<void> {
    if (state.diesAt === moment) {
      state.isDead = true;
      await new Promise(() => undefined);
    }
  }

  /** Whatever the app asks of the phone or the API. When the process dies at
   *  it, nobody gets the result, and nothing after it runs. */
  async function step<T>(name: string, run: () => T): Promise<T> {
    await dieIfAt(`before ${name}`);
    const result = run();
    await dieIfAt(`after ${name}`);
    return result;
  }

  return Object.assign(state, { step });
});

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios' },
}));
vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: ({ key }: { key: string }) =>
      device.step('marker read', () => ({
        value: device.preferences.get(key) ?? null,
      })),
    set: ({ key, value }: { key: string; value: string }) =>
      device.step('marker write', () => {
        if (device.preferencesRefuseWrites) {
          throw new Error('UserDefaults unavailable');
        }
        device.preferences.set(key, value);
      }),
    remove: ({ key }: { key: string }) =>
      device.step('marker removal', () => {
        if (device.preferencesRefuseDeletes) {
          throw new Error('UserDefaults unavailable');
        }
        device.preferences.delete(key);
      }),
  },
}));
vi.mock('capacitor-secure-storage-plugin', () => {
  function existing(key: string): string {
    const value = device.keychain.get(key);
    if (value === undefined) {
      throw new Error('Item with given key does not exist');
    }
    return value;
  }
  return {
    SecureStoragePlugin: {
      get: ({ key }: { key: string }) =>
        device.step('token read', () => ({ value: existing(key) })),
      set: ({ key, value }: { key: string; value: string }) =>
        device.step('token write', () => {
          device.keychain.set(key, value);
        }),
      remove: ({ key }: { key: string }) =>
        device.step('token removal', () => {
          existing(key);
          if (device.keychainRefusesDeletes) {
            throw new Error('Keychain error -25308');
          }
          device.keychain.delete(key);
        }),
    },
  };
});

const GUEST = {
  id: 'guest-1',
  email: 'anon-1@anonymous.knowtis.local',
  name: 'Guest',
  avatarUrl: null,
  isAnonymous: true,
};
const REGISTERED = {
  id: 'user-1',
  email: 'jane@knowtis.app',
  name: 'Jane',
  avatarUrl: null,
  isAnonymous: false,
};
const CREDENTIALS = { email: 'jane@knowtis.app', password: 'pass' };
const GUEST_AT = accessTokenFor(GUEST.id, 'rotated');

const runningTest = new AsyncLocalStorage<number>();
let currentTest = 0;
let replies: Record<string, { status: number; body: unknown }>;
let sent: { path: string; body: unknown; authorization: string | undefined }[];

function sentPaths(): string[] {
  return sent.map(({ path }) => path);
}

function refreshedAs(userId: string) {
  return {
    status: 200,
    body: {
      accessToken: accessTokenFor(userId, 'rotated'),
      refreshToken: 'rotated-rt',
    },
  };
}

/** A test that times out keeps running. Its launch stops here if it ends that
 *  late, and `fetch` leaves the app it launched without an answer, so neither
 *  uses the device of the next test. */
async function launchApp() {
  const launchedBy = currentTest;
  runningTest.enterWith(launchedBy);
  vi.resetModules();
  const app = await import('../setup');
  const { performSessionLogout } = await import('../perform-session-logout');
  if (launchedBy !== currentTest) {
    throw new Error('The test that launched the app is over');
  }
  const { authApi, authStore } = app;
  return {
    ...app,
    signOut: () => performSessionLogout({ authApi, authStore }),
  };
}

function markedGuest(): string | undefined {
  const marker = localStorage.getItem(ANON_STORAGE_KEY);
  return marker ? JSON.parse(marker).userId : undefined;
}

beforeAll(async () => {
  await launchApp();
}, WARM_UP_TIMEOUT_MS);

beforeEach(() => {
  currentTest += 1;
  localStorage.clear();
  device.keychain.clear();
  device.preferences.clear();
  device.keychainRefusesDeletes = false;
  device.preferencesRefuseDeletes = false;
  device.preferencesRefuseWrites = false;
  device.diesAt = '';
  device.isDead = false;
  sent = [];
  replies = {
    '/auth/refresh': refreshedAs(GUEST.id),
    '/auth/me': { status: 200, body: { user: GUEST } },
    '/auth/anonymous': {
      status: 201,
      body: {
        user: { id: 'guest-2', name: 'Guest', isAnonymous: true },
        accessToken: accessTokenFor('guest-2'),
        refreshToken: 'guest-rt',
      },
    },
    '/auth/logout': { status: 503, body: {} },
    '/auth/login': {
      status: 200,
      body: {
        user: REGISTERED,
        tokens: {
          accessToken: accessTokenFor(REGISTERED.id),
          refreshToken: 'login-rt',
        },
      },
    },
  };
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (runningTest.getStore() !== currentTest) {
      return new Promise(() => undefined);
    }
    const path = new URL(url).pathname.replace('/api/v1', '');
    const headers = init.headers as Record<string, string>;
    sent.push({
      path,
      body: init.body ? JSON.parse(init.body as string) : undefined,
      authorization: headers['Authorization'],
    });
    const { status, body } = await device.step(path, () => replies[path]);
    return new Response(JSON.stringify(body), { status });
  });
});

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('opening the iOS app after iOS cleared web storage', () => {
  beforeEach(() => {
    device.preferences.set(LAUNCH_KEY, '1');
    device.keychain.set(KEYCHAIN_KEY, 'stored-rt');
  });

  it('restores the same guest', async () => {
    const { authStore, initAuth, tokenStorage } = await launchApp();

    await initAuth();

    expect(sent).toEqual([
      expect.objectContaining({
        path: '/auth/refresh',
        body: { refreshToken: 'stored-rt' },
      }),
      expect.objectContaining({
        path: '/auth/me',
        authorization: `Bearer ${GUEST_AT}`,
      }),
    ]);
    expect(authStore.getState().user).toEqual(GUEST);
    expect(markedGuest()).toBe('guest-1');
    expect(tokenStorage.getAccessToken()).toBe(GUEST_AT);
    expect(device.keychain.get(KEYCHAIN_KEY)).toBe('rotated-rt');
  });

  it('restores a registered user', async () => {
    replies['/auth/refresh'] = refreshedAs(REGISTERED.id);
    replies['/auth/me'].body = { user: REGISTERED };
    const { authStore, initAuth } = await launchApp();

    await initAuth();

    expect(authStore.getState().user).toEqual(REGISTERED);
    expect(authStore.getState().isAuthenticated).toBe(true);
    expect(markedGuest()).toBeUndefined();
    expect(sentPaths()).toEqual(['/auth/refresh', '/auth/me']);
  });

  it.each([
    ['the refresh', '/auth/refresh'],
    ['the profile', '/auth/me'],
  ])(
    'creates no guest and keeps the Keychain token when %s cannot be reached',
    async (_label, path) => {
      replies[path] = { status: 503, body: {} };
      const { authStore, initAuth } = await launchApp();

      await initAuth();

      expect(sentPaths()).not.toContain('/auth/anonymous');
      expect(authStore.getState().user).toBeNull();
      expect(authStore.getState().isLoading).toBe(false);
      expect(device.keychain.has(KEYCHAIN_KEY)).toBe(true);
    }
  );

  it('creates no guest over a session whose profile the API refuses', async () => {
    replies['/auth/me'] = { status: 401, body: {} };
    const { initAuth } = await launchApp();

    await initAuth();

    expect(sentPaths()).not.toContain('/auth/anonymous');
    expect(device.keychain.get(KEYCHAIN_KEY)).toBe('rotated-rt');
  });

  it('starts a new guest once the API rejects the stored token', async () => {
    replies['/auth/refresh'] = {
      status: 401,
      body: { code: 'TOKEN_REUSE_DETECTED' },
    };
    const { authStore, initAuth } = await launchApp();

    await initAuth();

    expect(authStore.getState().user?.id).toBe('guest-2');
    expect(device.keychain.get(KEYCHAIN_KEY)).toBe('guest-rt');
  });

  it('moves the notes of a guest who logs in after a boot that failed', async () => {
    replies['/auth/refresh'].status = 503;
    const { authApi, initAuth } = await launchApp();
    await initAuth();
    replies['/auth/refresh'].status = 200;
    sent = [];

    await authApi.login(CREDENTIALS);

    expect(sentPaths()).toEqual(['/auth/refresh', '/auth/me', '/auth/login']);
    expect(sent[2].body).toEqual({
      ...CREDENTIALS,
      anonymousUserId: 'guest-1',
      anonymousToken: GUEST_AT,
    });
    expect(device.keychain.get(KEYCHAIN_KEY)).toBe('login-rt');
  });

  it('claims no guest when the stored session belongs to an account', async () => {
    replies['/auth/refresh'] = refreshedAs('user-2');
    replies['/auth/me'].body = { user: { ...REGISTERED, id: 'user-2' } };
    const { authApi, authStore } = await launchApp();

    await authApi.login(CREDENTIALS);

    expect(sent.at(-1)?.body).toEqual(CREDENTIALS);
    expect(authStore.getState().user?.id).toBe(REGISTERED.id);
    expect(markedGuest()).toBeUndefined();
  });
});

describe('moving through the iOS app', () => {
  it.each([
    ['a guest', GUEST],
    ['a registered user', REGISTERED],
  ])('refreshes the session of %s once', async (_label, user) => {
    device.preferences.set(LAUNCH_KEY, '1');
    device.keychain.set(KEYCHAIN_KEY, 'stored-rt');
    replies['/auth/refresh'] = refreshedAs(user.id);
    replies['/auth/me'].body = { user };
    const { initAuth } = await launchApp();

    await initAuth();
    await initAuth();

    expect(sentPaths()).toEqual(['/auth/refresh', '/auth/me']);
  });
});

describe('opening the iOS app for the first time', () => {
  it.each([
    ['after a reinstall that left a token in the Keychain', 'previous-rt'],
    ['on a new device', undefined],
  ])('creates a guest %s', async (_label, leftover) => {
    if (leftover) {
      device.keychain.set(KEYCHAIN_KEY, leftover);
    }
    const { authStore, initAuth } = await launchApp();

    await initAuth();

    expect(sentPaths()).toEqual(['/auth/anonymous']);
    expect(authStore.getState().user?.id).toBe('guest-2');
    expect(device.keychain.get(KEYCHAIN_KEY)).toBe('guest-rt');
    expect(device.preferences.has(LAUNCH_KEY)).toBe(true);
  });
});

describe('after a logout that neither the Keychain nor the server completed', () => {
  async function signOutInVain() {
    replies['/auth/refresh'] = refreshedAs(REGISTERED.id);
    replies['/auth/me'].body = { user: REGISTERED };
    const app = await launchApp();
    await app.initAuth();
    expect(app.authStore.getState().user).toEqual(REGISTERED);
    device.keychainRefusesDeletes = true;
    await app.signOut();
    expect(sentPaths().at(-1)).toBe('/auth/logout');
    expect(device.keychain.get(KEYCHAIN_KEY)).toBe('rotated-rt');
    sent = [];
    return app;
  }

  beforeEach(() => {
    device.preferences.set(LAUNCH_KEY, '1');
    device.keychain.set(KEYCHAIN_KEY, 'stored-rt');
  });

  describe.each([
    ['the Keychain deletes again', false],
    ['the Keychain keeps refusing deletes', true],
  ])('while %s', (_label, keepsRefusing) => {
    async function signOut() {
      const app = await signOutInVain();
      device.keychainRefusesDeletes = keepsRefusing;
      return app;
    }

    it('opens as a new guest after a relaunch', async () => {
      await signOut();
      const { authStore, initAuth } = await launchApp();

      await initAuth();

      expect(sentPaths()).toEqual(['/auth/anonymous']);
      expect(authStore.getState().user?.id).toBe('guest-2');
      expect(device.keychain.get(KEYCHAIN_KEY)).toBe('guest-rt');
    });

    it.each(['initAuth', 'ensureGuestSession'] as const)(
      'gives %s of the same process a new guest',
      async (open) => {
        const app = await signOut();

        await app[open]();

        expect(sentPaths()).toEqual(['/auth/anonymous']);
        expect(app.authStore.getState().user?.id).toBe('guest-2');
      }
    );

    it('takes no guest from the leftover token at the next login', async () => {
      const { authApi } = await signOut();

      await authApi.login(CREDENTIALS);

      expect(sent).toEqual([
        expect.objectContaining({ path: '/auth/login', body: CREDENTIALS }),
      ]);
    });

    it.each([
      ['login', 'login-rt', REGISTERED.id],
      ['guest', 'guest-rt', 'guest-2'],
    ] as const)(
      'keeps the session of the next %s through a relaunch',
      async (next, stored, userId) => {
        const app = await signOut();
        await (next === 'login'
          ? app.authApi.login(CREDENTIALS)
          : app.initAuth());
        sent = [];
        replies['/auth/refresh'] = refreshedAs(userId);
        const { authStore, initAuth } = await launchApp();

        await initAuth();

        expect(sent).toEqual([
          expect.objectContaining({
            path: '/auth/refresh',
            body: { refreshToken: stored },
          }),
        ]);
        expect(authStore.getState().user?.id).toBe(userId);
      }
    );
  });

  describe('when the phone stores the next token but not the marker', () => {
    async function failToOpen(next: 'login' | 'guest') {
      const app = await signOutInVain();
      device.preferencesRefuseWrites = true;
      await (next === 'login'
        ? expect(app.authApi.login(CREDENTIALS)).rejects.toThrow()
        : app.initAuth());
      device.preferencesRefuseWrites = false;
      sent = [];
      return app;
    }

    it.each(['login', 'guest'] as const)(
      'opens no %s, and a new guest after a relaunch',
      async (next) => {
        const { authStore, tokenStorage } = await failToOpen(next);
        expect(authStore.getState().user).toBeNull();
        expect(tokenStorage.hasTokens()).toBe(false);
        const relaunched = await launchApp();

        await relaunched.initAuth();

        expect(sentPaths()).toEqual(['/auth/anonymous']);
        expect(relaunched.authStore.getState().user?.id).toBe('guest-2');
        expect(device.keychain.get(KEYCHAIN_KEY)).toBe('guest-rt');
      }
    );

    it('keeps the session of the login that works afterwards', async () => {
      const { authApi } = await failToOpen('login');
      await authApi.login(CREDENTIALS);
      sent = [];
      const { authStore, initAuth } = await launchApp();

      await initAuth();

      expect(sent).toEqual([
        expect.objectContaining({
          path: '/auth/refresh',
          body: { refreshToken: 'login-rt' },
        }),
      ]);
      expect(authStore.getState().user?.id).toBe(REGISTERED.id);
    });
  });
});

describe('an app that dies while it signs an account out', () => {
  async function openSignedIn() {
    device.preferences.set(LAUNCH_KEY, '1');
    device.keychain.set(KEYCHAIN_KEY, 'stored-rt');
    replies['/auth/refresh'] = refreshedAs(REGISTERED.id);
    replies['/auth/me'].body = { user: REGISTERED };
    const app = await launchApp();
    await app.initAuth();
    expect(app.authStore.getState().user).toEqual(REGISTERED);
    return app;
  }

  async function untilDead(): Promise<void> {
    await vi.waitFor(() => expect(device.isDead).toBe(true));
  }

  async function relaunch() {
    device.diesAt = '';
    device.isDead = false;
    sent = [];
    const app = await launchApp();
    await app.initAuth();
    return app;
  }

  async function expectNewGuestForGood(): Promise<void> {
    const { authStore } = await relaunch();
    expect(sentPaths()).toEqual(['/auth/anonymous']);
    expect(authStore.getState().user?.id).toBe('guest-2');

    replies['/auth/refresh'] = refreshedAs('guest-2');
    const next = await relaunch();
    expect(sent).toEqual([
      expect.objectContaining({
        path: '/auth/refresh',
        body: { refreshToken: 'guest-rt' },
      }),
    ]);
    expect(next.authStore.getState().user?.id).toBe('guest-2');
  }

  it.each([
    'before token read',
    'after token read',
    'before marker removal',
    'after marker removal',
    'before token removal',
    'after token removal',
    'before marker write',
    'after marker write',
    'before /auth/logout',
    'after /auth/logout',
  ])('never opens as that account again: %s', async (moment) => {
    const app = await openSignedIn();
    device.diesAt = moment;

    void app.signOut();
    await untilDead();

    await expectNewGuestForGood();
  });

  it.each([
    'before /auth/refresh',
    'after /auth/refresh',
    'before token write',
    'after token write',
  ])(
    'never opens as that account again, behind a refresh: %s',
    async (moment) => {
      const app = await openSignedIn();
      device.diesAt = moment;

      void app.authApi.refreshToken().catch(() => undefined);
      await untilDead();
      void app.signOut();

      await expectNewGuestForGood();
    }
  );

  it.each([
    'before /auth/login',
    'after /auth/login',
    'before token write',
    'after token write',
  ])(
    'never opens as that account again, behind a login: %s',
    async (moment) => {
      const app = await openSignedIn();
      device.diesAt = moment;

      void app.authApi.login(CREDENTIALS).catch(() => undefined);
      void app.signOut();
      await untilDead();

      await expectNewGuestForGood();
    }
  );

  it('never opens as that account again when a login waits behind the logout', async () => {
    const app = await openSignedIn();
    device.diesAt = 'before /auth/logout';

    void app.signOut();
    void app.authApi.login(CREDENTIALS).catch(() => undefined);
    await untilDead();

    await expectNewGuestForGood();
  });

  it.each(['before', 'after'])(
    'keeps the session of a login asked for %s the logout',
    async (order) => {
      const app = await openSignedIn();

      if (order === 'after') {
        void app.signOut();
      }
      const login = app.authApi.login(CREDENTIALS);
      if (order === 'before') {
        void app.signOut();
      }
      await login;
      const { authStore } = await relaunch();

      expect(sent).toEqual([
        expect.objectContaining({
          path: '/auth/refresh',
          body: { refreshToken: 'login-rt' },
        }),
      ]);
      expect(authStore.getState().user?.id).toBe(REGISTERED.id);
    }
  );

  it('never opens as that account again when the phone deletes neither the token nor the marker', async () => {
    const app = await openSignedIn();
    device.keychainRefusesDeletes = true;
    device.preferencesRefuseDeletes = true;

    await app.signOut();

    await expectNewGuestForGood();
  });

  it('never opens as that account again when the token outlives the sign-out request', async () => {
    const app = await openSignedIn();
    device.diesAt = 'before token read';
    void app.signOut();
    await untilDead();
    device.keychainRefusesDeletes = true;
    replies['/auth/anonymous'].status = 503;
    await relaunch();
    expect(device.keychain.get(KEYCHAIN_KEY)).toBe('rotated-rt');

    localStorage.clear();
    replies['/auth/anonymous'].status = 201;

    await expectNewGuestForGood();
  });

  it('sends the old token at no boot and no login while the API is down', async () => {
    const app = await openSignedIn();
    device.diesAt = 'before token read';
    void app.signOut();
    await untilDead();
    replies['/auth/anonymous'].status = 503;

    const { authApi } = await relaunch();
    await authApi.login(CREDENTIALS);

    expect(sent).toEqual([
      expect.objectContaining({ path: '/auth/anonymous', body: {} }),
      expect.objectContaining({ path: '/auth/login', body: CREDENTIALS }),
    ]);
  });
});

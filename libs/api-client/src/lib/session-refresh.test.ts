import type { TokenStorage } from '@jovandyaz/auth-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiClientError, type IHttpClient } from './http-client';
import { classifyRefreshFailure } from './refresh-failure';
import {
  markSessionOwnerChange,
  refreshSessionTokens,
  replaceSession,
  withSameSessionOwner,
  withSessionLock,
  type RefreshTokenVault,
} from './session-refresh';
import {
  isSignOutRequested,
  requestSignOut,
  settleSignOut,
} from './sign-out-request';

function createHttpClient(accessToken = 'new-access') {
  return {
    post: vi.fn().mockResolvedValue({ accessToken, refreshToken: 'rt' }),
  } as unknown as IHttpClient;
}

function createVault(stored: string | null = 'stored-rt') {
  return {
    read: vi.fn<RefreshTokenVault['read']>().mockResolvedValue(stored),
    write: vi.fn<RefreshTokenVault['write']>().mockResolvedValue(undefined),
    clear: vi.fn<RefreshTokenVault['clear']>().mockResolvedValue(undefined),
  };
}

function rotatingHttpClient() {
  const post = vi.fn().mockResolvedValue({
    accessToken: 'new-access',
    refreshToken: 'rotated-rt',
  });
  return { client: { post } as unknown as IHttpClient, post };
}

function createTokenStorage() {
  return {
    setAccessToken: vi.fn(),
    getAccessToken: vi.fn(),
    clearTokens: vi.fn(),
    hasTokens: vi.fn(),
  } as unknown as TokenStorage;
}

function createLockManager() {
  let queue: Promise<unknown> = Promise.resolve();
  return {
    request: vi.fn((_name: string, task: () => Promise<unknown>) => {
      const run = queue.then(task);
      queue = run.catch(() => undefined);
      return run;
    }),
  };
}

/** What a failed test would leave waiting, and the shared queue with it. */
const releases: (() => void)[] = [];

function createGate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  releases.push(open);
  return { opened, open: () => open() };
}

function stubTimeouts() {
  const controllers: AbortController[] = [];
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const controller = new AbortController();
    controllers.push(controller);
    releases.push(() => controller.abort());
    return controller.signal;
  });
  return {
    timeout,
    expire: (signal: AbortSignal | undefined) =>
      controllers.find((controller) => controller.signal === signal)?.abort(),
  };
}

function unansweredUntilAborted() {
  return vi.fn(
    (_path: string, _body: unknown, options: { signal: AbortSignal }) =>
      new Promise<never>((_resolve, reject) => {
        options.signal.addEventListener('abort', () =>
          reject(new ApiClientError('signal timed out', 0, 'NETWORK_ERROR'))
        );
      })
  );
}

afterEach(async () => {
  releases.splice(0).forEach((release) => release());
  await withSessionLock(() => Promise.resolve()).catch(() => undefined);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each([
  ['with the Web Locks API', () => ({ locks: createLockManager() })],
  ['without the Web Locks API', () => ({})],
])('withSessionLock %s', (_label, createNavigator) => {
  beforeEach(() => {
    vi.stubGlobal('navigator', createNavigator());
  });

  it('starts a task only after the one before it settles', async () => {
    const gate = createGate();
    const events: string[] = [];

    const first = withSessionLock(async () => {
      events.push('first starts');
      await gate.opened;
      events.push('first ends');
    });
    const second = withSessionLock(async () => {
      events.push('second starts');
    });
    await vi.waitFor(() => {
      expect(events).toEqual(['first starts']);
    });
    gate.open();
    await Promise.all([first, second]);

    expect(events).toEqual(['first starts', 'first ends', 'second starts']);
  });

  it('releases the queue when a task rejects', async () => {
    const failure = new Error('boom');

    const first = withSessionLock(() => Promise.reject(failure));
    const second = withSessionLock(() => Promise.resolve('ran'));

    await expect(first).rejects.toBe(failure);
    await expect(second).resolves.toBe('ran');
  });

  it('gives up a task whose session changed hands while it waited', async () => {
    const task = vi.fn().mockResolvedValue(undefined);

    const login = withSessionLock(async () => markSessionOwnerChange());
    const queued = withSameSessionOwner(task).catch((error: unknown) => error);
    await login;

    expect(classifyRefreshFailure(await queued)).toBe('unavailable');
    expect(task).not.toHaveBeenCalled();
  });

  it('gives the requests of one task a single deadline, counted from its turn', async () => {
    const { timeout } = stubTimeouts();
    const gate = createGate();

    const first = withSessionLock(() => gate.opened);
    const second = withSessionLock(async (request) => request);
    await vi.waitFor(() => expect(timeout).toHaveBeenCalledOnce());
    gate.open();
    await first;

    const request = await second;

    expect(request).toEqual({ skipAuth: true, signal: expect.anything() });
    expect(request.signal).toBe(timeout.mock.results[1]?.value);
    expect(timeout.mock.calls).toEqual([[30_000], [30_000]]);
  });

  it('runs a task queued after the session changed hands', async () => {
    await withSessionLock(async () => markSessionOwnerChange());

    await expect(
      withSameSessionOwner(() => Promise.resolve('ran'))
    ).resolves.toBe('ran');
  });
});

describe('a browser that denies or takes back the Web Lock', () => {
  it('runs the task without the lock when the browser refuses it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const denied = new DOMException('denied', 'SecurityError');
    vi.stubGlobal('navigator', {
      locks: { request: vi.fn().mockRejectedValue(denied) },
    });
    const task = vi.fn().mockResolvedValue('ran');

    await expect(withSessionLock(task)).resolves.toBe('ran');

    expect(task).toHaveBeenCalledOnce();
  });

  it('never runs a task twice when the lock is stolen halfway', async () => {
    const stolen = new DOMException('stolen', 'AbortError');
    vi.stubGlobal('navigator', {
      locks: {
        request: async (_name: string, run: () => Promise<unknown>) => {
          await run();
          throw stolen;
        },
      },
    });
    const task = vi.fn().mockResolvedValue('ran');

    await expect(withSessionLock(task)).rejects.toBe(stolen);

    expect(task).toHaveBeenCalledOnce();
  });
});

describe('replaceSession', () => {
  const TOKENS = { accessToken: 'login-at', refreshToken: 'login-rt' };

  it('stores the refresh token before the access token can be used', async () => {
    const vault = createVault();
    const tokenStorage = createTokenStorage();

    await replaceSession(TOKENS, tokenStorage, vault);

    expect(vault.write).toHaveBeenCalledWith('login-rt');
    expect(tokenStorage.setAccessToken).toHaveBeenCalledWith('login-at');
    expect(vault.write.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(tokenStorage.setAccessToken).mock.invocationCallOrder[0] ?? 0
    );
  });

  it('makes work queued for the previous session give up', async () => {
    vi.stubGlobal('navigator', {});
    const task = vi.fn();

    const login = withSessionLock(() =>
      replaceSession({ accessToken: 'login-at' }, createTokenStorage())
    );
    const queued = withSameSessionOwner(task).catch((error: unknown) => error);
    await login;

    expect(classifyRefreshFailure(await queued)).toBe('unavailable');
    expect(task).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the Keychain refuses the token',
      TOKENS,
      new Error('Keychain error -34018'),
    ],
    ['the response carries none', { accessToken: 'login-at' }, undefined],
  ])('leaves the session in place when %s', async (_label, tokens, failure) => {
    vi.stubGlobal('navigator', {});
    const vault = createVault();
    if (failure) {
      vault.write.mockRejectedValue(failure);
    }
    const tokenStorage = createTokenStorage();

    const login = withSessionLock(() =>
      replaceSession(tokens, tokenStorage, vault)
    );
    const queued = withSameSessionOwner(() => Promise.resolve('ran'));

    await expect(login).rejects.toThrow();
    await expect(queued).resolves.toBe('ran');
    expect(tokenStorage.setAccessToken).not.toHaveBeenCalled();
  });
});

describe('refreshSessionTokens', () => {
  it('serializes the refresh through the Web Locks API when available', async () => {
    const acquired: string[] = [];
    const locks = {
      request: vi.fn(async (name: string, cb: (lock: unknown) => unknown) => {
        acquired.push(name);
        return cb({ name });
      }),
    };
    vi.stubGlobal('navigator', { locks });
    const httpClient = createHttpClient();
    const tokenStorage = createTokenStorage();

    await refreshSessionTokens(httpClient, tokenStorage);

    expect(acquired).toEqual(['knowtis-auth-refresh']);
    expect(httpClient.post).toHaveBeenCalledWith(
      '/auth/refresh',
      {},
      { skipAuth: true, signal: expect.any(AbortSignal) }
    );
    expect(tokenStorage.setAccessToken).toHaveBeenCalledWith('new-access');
  });

  it('falls back to a direct refresh when Web Locks is unavailable', async () => {
    vi.stubGlobal('navigator', {});
    const httpClient = createHttpClient();
    const tokenStorage = createTokenStorage();

    const tokens = await refreshSessionTokens(httpClient, tokenStorage);

    expect(tokens.accessToken).toBe('new-access');
    expect(httpClient.post).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent callers in the same tab into a single request', async () => {
    vi.stubGlobal('navigator', {});
    const httpClient = createHttpClient();
    const tokenStorage = createTokenStorage();

    const [first, second] = await Promise.all([
      refreshSessionTokens(httpClient, tokenStorage),
      refreshSessionTokens(httpClient, tokenStorage),
    ]);

    expect(httpClient.post).toHaveBeenCalledTimes(1);
    expect(first).toBe(second);
  });

  it('sends nothing when a login finished while the refresh waited', async () => {
    vi.stubGlobal('navigator', {});
    const httpClient = createHttpClient();
    const tokenStorage = createTokenStorage();

    const login = withSessionLock(async () => markSessionOwnerChange());
    const refresh = refreshSessionTokens(httpClient, tokenStorage).catch(
      (error: unknown) => error
    );
    await login;

    expect(classifyRefreshFailure(await refresh)).toBe('unavailable');
    expect(httpClient.post).not.toHaveBeenCalled();
    expect(tokenStorage.setAccessToken).not.toHaveBeenCalled();
  });
});

describe('a cookie refresh the server never answers', () => {
  function cookieRefresh() {
    const locks = createLockManager();
    vi.stubGlobal('navigator', { locks });
    const timeouts = stubTimeouts();
    const post = unansweredUntilAborted();
    const tokenStorage = createTokenStorage();
    const refresh = refreshSessionTokens(
      { post } as unknown as IHttpClient,
      tokenStorage
    ).catch((error: unknown) => error);

    async function expireAttempt(attempt: number): Promise<void> {
      await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(attempt));
      expect(timeouts.timeout).toHaveBeenLastCalledWith(10_000);
      timeouts.expire(post.mock.calls[attempt - 1]?.[2].signal);
    }
    return { expireAttempt, locks, post, refresh, tokenStorage };
  }

  it('is asked once more under the same lock, while the API still accepts the cookie', async () => {
    const { expireAttempt, locks, post, refresh, tokenStorage } =
      cookieRefresh();

    await expireAttempt(1);
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(locks.request).toHaveBeenCalledOnce();
    await expireAttempt(2);

    expect(classifyRefreshFailure(await refresh)).toBe('unavailable');
    expect(post).toHaveBeenCalledTimes(2);
    expect(tokenStorage.setAccessToken).not.toHaveBeenCalled();
  });

  it('keeps the session when the second attempt is answered', async () => {
    const { expireAttempt, post, refresh, tokenStorage } = cookieRefresh();

    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    post.mockResolvedValue({ accessToken: 'new-access' } as never);
    await expireAttempt(1);

    await expect(refresh).resolves.toEqual({ accessToken: 'new-access' });
    expect(tokenStorage.setAccessToken).toHaveBeenCalledWith('new-access');
  });

  it.each([
    ['is repeated while the API still accepts the cookie', 19_999, 2],
    ['is not repeated once the cookie would read as stolen', 20_000, 1],
  ])('%s, %i ms after it was sent', async (_label, ms, sent) => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const { expireAttempt, post, refresh } = cookieRefresh();
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    post.mockRejectedValue(new ApiClientError('No answer', 0) as never);

    now.mockReturnValue(1_000_000 + ms);
    await expireAttempt(1);

    expect(classifyRefreshFailure(await refresh)).toBe('unavailable');
    expect(post).toHaveBeenCalledTimes(sent);
  });

  it.each([401, 429, 503])('is not repeated after a %i', async (status) => {
    vi.stubGlobal('navigator', {});
    const refusal = new ApiClientError('No', status);
    const post = vi.fn().mockRejectedValue(refusal);

    await expect(
      refreshSessionTokens(
        { post } as unknown as IHttpClient,
        createTokenStorage()
      )
    ).rejects.toBe(refusal);

    expect(post).toHaveBeenCalledOnce();
  });
});

describe('checking whose session a refresh returned', () => {
  it('comes before anything can use the access token', async () => {
    vi.stubGlobal('navigator', {});
    const tokenStorage = createTokenStorage();
    const confirmOwner = vi.fn(async () => {
      expect(tokenStorage.setAccessToken).not.toHaveBeenCalled();
    });

    await refreshSessionTokens(
      createHttpClient(),
      tokenStorage,
      undefined,
      confirmOwner
    );

    expect(confirmOwner).toHaveBeenCalledWith('new-access', {
      skipAuth: true,
      signal: expect.any(AbortSignal),
    });
    expect(tokenStorage.setAccessToken).toHaveBeenCalledWith('new-access');
  });

  it('withholds the access token, not the stored one, when it fails', async () => {
    vi.stubGlobal('navigator', {});
    const { client } = rotatingHttpClient();
    const tokenStorage = createTokenStorage();
    const vault = createVault();
    const unknownOwner = new Error('owner unreadable');

    await expect(
      refreshSessionTokens(client, tokenStorage, vault, () =>
        Promise.reject(unknownOwner)
      )
    ).rejects.toBe(unknownOwner);

    expect(vault.write).toHaveBeenCalledWith('rotated-rt');
    expect(tokenStorage.setAccessToken).not.toHaveBeenCalled();
  });
});

describe('refreshSessionTokens with a refresh-token vault', () => {
  it("posts the vault's refresh token in the body", async () => {
    vi.stubGlobal('navigator', {});
    const { client, post } = rotatingHttpClient();
    const tokenStorage = createTokenStorage();

    await refreshSessionTokens(client, tokenStorage, createVault('stored-rt'));

    expect(post).toHaveBeenCalledWith(
      '/auth/refresh',
      { refreshToken: 'stored-rt' },
      { skipAuth: true, signal: expect.any(AbortSignal) }
    );
    expect(tokenStorage.setAccessToken).toHaveBeenCalledWith('new-access');
  });

  it('stops waiting for the server after 30 seconds', async () => {
    vi.stubGlobal('navigator', {});
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const { client, post } = rotatingHttpClient();

    await refreshSessionTokens(client, createTokenStorage(), createVault());

    expect(timeout).toHaveBeenCalledWith(30_000);
    expect(post.mock.calls[0][2]).toMatchObject({
      signal: timeout.mock.results[0]?.value,
    });
  });

  it('writes the rotated token before resolving', async () => {
    vi.stubGlobal('navigator', {});
    const { client } = rotatingHttpClient();
    const vault = createVault();
    let finishWrite: () => void = () => undefined;
    vault.write.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishWrite = resolve;
        })
    );
    let resolved = false;

    const refresh = refreshSessionTokens(
      client,
      createTokenStorage(),
      vault
    ).then((tokens) => {
      resolved = true;
      return tokens;
    });
    await vi.waitFor(() => {
      expect(vault.write).toHaveBeenCalledWith('rotated-rt');
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(resolved).toBe(false);
    finishWrite();
    await expect(refresh).resolves.toMatchObject({
      refreshToken: 'rotated-rt',
    });
  });

  it('rejects like the web path, without a request, when the vault is empty', async () => {
    vi.stubGlobal('navigator', {});
    const { client, post } = rotatingHttpClient();
    const vault = createVault(null);

    const failure = await refreshSessionTokens(
      client,
      createTokenStorage(),
      vault
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ApiClientError);
    expect(failure).toMatchObject({ status: 400 });
    expect(classifyRefreshFailure(failure)).toBe('rejected');
    expect(post).not.toHaveBeenCalled();
    expect(vault.write).not.toHaveBeenCalled();
  });

  it.each(['INVALID_REFRESH_TOKEN', 'SESSION_EXPIRED', 'TOKEN_REUSE_DETECTED'])(
    'clears the vault when the refresh is rejected with %s',
    async (code) => {
      vi.stubGlobal('navigator', {});
      const rejection = new ApiClientError('Unauthorized', 401, code);
      const httpClient = {
        post: vi.fn().mockRejectedValue(rejection),
      } as unknown as IHttpClient;
      const vault = createVault();

      await expect(
        refreshSessionTokens(httpClient, createTokenStorage(), vault)
      ).rejects.toBe(rejection);

      expect(vault.clear).toHaveBeenCalledOnce();
      expect(vault.write).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['a proxy that answers 403', new ApiClientError('Forbidden', 403)],
    ['a proxy that answers 400', new ApiClientError('Bad Request', 400)],
    ['a 401 that names no auth error', new ApiClientError('Nope', 401, 'WAF')],
  ])(
    'keeps the vault and reports the refresh unavailable on %s',
    async (_label, refusal) => {
      vi.stubGlobal('navigator', {});
      const httpClient = {
        post: vi.fn().mockRejectedValue(refusal),
      } as unknown as IHttpClient;
      const vault = createVault();

      const failure = await refreshSessionTokens(
        httpClient,
        createTokenStorage(),
        vault
      ).catch((error: unknown) => error);

      expect(classifyRefreshFailure(failure)).toBe('unavailable');
      expect(failure).toMatchObject({ cause: refusal });
      expect(vault.clear).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['a rotation the API could not finish', new ApiClientError('Boom', 500)],
    ['a server error', new ApiClientError('Boom', 503)],
    ['a network failure', new ApiClientError('Network error', 0)],
  ])('keeps the vault when the refresh meets %s', async (_label, failure) => {
    vi.stubGlobal('navigator', {});
    const httpClient = {
      post: vi.fn().mockRejectedValue(failure),
    } as unknown as IHttpClient;
    const vault = createVault();

    await expect(
      refreshSessionTokens(httpClient, createTokenStorage(), vault)
    ).rejects.toBe(failure);

    expect(vault.clear).not.toHaveBeenCalled();
    expect(vault.write).not.toHaveBeenCalled();
  });

  it('keeps the vault and sends nothing when the Keychain cannot be read', async () => {
    vi.stubGlobal('navigator', {});
    const { client, post } = rotatingHttpClient();
    const vault = createVault();
    const keychainFailure = new Error('Keychain error -25308');
    vault.read.mockRejectedValue(keychainFailure);

    const failure = await refreshSessionTokens(
      client,
      createTokenStorage(),
      vault
    ).catch((error: unknown) => error);

    expect(failure).toBe(keychainFailure);
    expect(classifyRefreshFailure(failure)).toBe('unavailable');
    expect(post).not.toHaveBeenCalled();
    expect(vault.clear).not.toHaveBeenCalled();
  });

  it('sends the old token again after the rotated one could not be stored', async () => {
    vi.stubGlobal('navigator', {});
    const { client, post } = rotatingHttpClient();
    const tokenStorage = createTokenStorage();
    const vault = createVault('stored-rt');
    const keychainFailure = new Error('Keychain error -34018');
    vault.write.mockRejectedValueOnce(keychainFailure);

    const failure = await refreshSessionTokens(
      client,
      tokenStorage,
      vault
    ).catch((error: unknown) => error);

    expect(classifyRefreshFailure(failure)).toBe('unavailable');
    expect(vault.clear).not.toHaveBeenCalled();
    expect(tokenStorage.setAccessToken).not.toHaveBeenCalled();
    await refreshSessionTokens(client, tokenStorage, vault);
    expect(post.mock.calls.map(([, body]) => body)).toEqual([
      { refreshToken: 'stored-rt' },
      { refreshToken: 'stored-rt' },
    ]);
  });

  it('sends the stored token once when two refreshes overlap', async () => {
    vi.stubGlobal('navigator', {});
    const { client, post } = rotatingHttpClient();
    const vault = createVault();
    const tokenStorage = createTokenStorage();

    const [first, second] = await Promise.all([
      refreshSessionTokens(client, tokenStorage, vault),
      refreshSessionTokens(client, tokenStorage, vault),
    ]);

    expect(first).toBe(second);
    expect(vault.read).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledOnce();
    expect(vault.write).toHaveBeenCalledOnce();
  });

  it('refuses a rotation whose response carries no refresh token', async () => {
    vi.stubGlobal('navigator', {});
    const httpClient = {
      post: vi.fn().mockResolvedValue({ accessToken: 'new-access' }),
    } as unknown as IHttpClient;
    const tokenStorage = createTokenStorage();
    const vault = createVault();

    await expect(
      refreshSessionTokens(httpClient, tokenStorage, vault)
    ).rejects.toThrow('The native session response carried no refresh token');

    expect(vault.write).not.toHaveBeenCalled();
    expect(tokenStorage.setAccessToken).not.toHaveBeenCalled();
  });
});

describe('after the user asked to sign out', () => {
  beforeEach(() => {
    const stored = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    });
    vi.stubGlobal('navigator', {});
    requestSignOut();
  });

  it('refuses to refresh with the cookie, without a request', async () => {
    const { client, post } = rotatingHttpClient();
    const tokenStorage = createTokenStorage();

    const error = await refreshSessionTokens(client, tokenStorage).catch(
      (failure: unknown) => failure
    );

    expect(classifyRefreshFailure(error)).toBe('rejected');
    expect(post).not.toHaveBeenCalled();
    expect(tokenStorage.setAccessToken).not.toHaveBeenCalled();
  });

  it('sends no token of the vault and leaves it for the logout to revoke', async () => {
    const { client, post } = rotatingHttpClient();
    const vault = createVault();

    const error = await refreshSessionTokens(
      client,
      createTokenStorage(),
      vault
    ).catch((failure: unknown) => failure);

    expect(classifyRefreshFailure(error)).toBe('rejected');
    expect(post).not.toHaveBeenCalled();
    expect(vault.clear).not.toHaveBeenCalled();
  });

  it('does not repeat a cookie refresh that was not answered', async () => {
    settleSignOut();
    const post = vi.fn(async () => {
      requestSignOut();
      throw new ApiClientError('signal timed out', 0, 'NETWORK_ERROR');
    });

    const error = await refreshSessionTokens(
      { post } as unknown as IHttpClient,
      createTokenStorage()
    ).catch((failure: unknown) => failure);

    expect(classifyRefreshFailure(error)).toBe('rejected');
    expect(post).toHaveBeenCalledOnce();
  });

  it('forgets the request once a new session is stored', async () => {
    const vault = createVault();
    vault.write.mockImplementation(async () => {
      expect(isSignOutRequested()).toBe(true);
    });

    await replaceSession(
      { accessToken: 'login-at', refreshToken: 'login-rt' },
      createTokenStorage(),
      vault
    );

    expect(vault.write).toHaveBeenCalledOnce();
    expect(isSignOutRequested()).toBe(false);
  });

  it('keeps the request while the new session cannot be stored', async () => {
    const vault = createVault();
    vault.write.mockRejectedValue(new Error('Keychain error -34018'));

    await expect(
      replaceSession(
        { accessToken: 'login-at', refreshToken: 'login-rt' },
        createTokenStorage(),
        vault
      )
    ).rejects.toThrow();

    expect(isSignOutRequested()).toBe(true);
  });

  it('refreshes again once the session has ended', async () => {
    const { client } = rotatingHttpClient();
    settleSignOut();

    await expect(
      refreshSessionTokens(client, createTokenStorage())
    ).resolves.toMatchObject({ accessToken: 'new-access' });
  });
});

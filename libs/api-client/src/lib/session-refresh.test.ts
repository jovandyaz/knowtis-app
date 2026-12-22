import type { TokenStorage } from '@jovandyaz/auth-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiClientError, type IHttpClient } from './http-client';
import { classifyRefreshFailure } from './refresh-failure';
import {
  markSessionOwnerChange,
  refreshSessionTokens,
  withSameSessionOwner,
  withSessionLock,
  type RefreshTokenVault,
} from './session-refresh';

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

function createGate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open: () => open() };
}

afterEach(() => {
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

  it('runs a task queued after the session changed hands', async () => {
    await withSessionLock(async () => markSessionOwnerChange());

    await expect(
      withSameSessionOwner(() => Promise.resolve('ran'))
    ).resolves.toBe('ran');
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
      {
        skipAuth: true,
      }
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

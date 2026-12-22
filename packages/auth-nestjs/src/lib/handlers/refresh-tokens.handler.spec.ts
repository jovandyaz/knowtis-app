import { AuthErrors } from '@jovandyaz/auth/server';
import { Logger } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import { err, ok } from 'neverthrow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  RotationOutcome,
  SessionEntity,
  SessionRepository,
} from '../ports/session.repository';
import type { TokenService } from '../ports/token.service';
import type { UserRepository } from '../ports/user.repository';
import { TokenHasher } from '../services/token-hasher.service';
import { RefreshTokensHandler } from './refresh-tokens.handler';

const TEST_KEY = 'PQV5tRVJdT2jlfeIfLDEUYt4RREaWnkTZuwZ1qGf5pI=';
const tokenHasher = new TokenHasher(TEST_KEY);

function createSession(overrides: Partial<SessionEntity> = {}): SessionEntity {
  return {
    id: 's1',
    userId: 'user-1',
    familyId: 'fam-1',
    refreshTokenHash: 'hash',
    rotatedAt: null,
    userAgent: null,
    ipAddress: null,
    expiresAt: new Date(Date.now() + 60_000),
    createdAt: new Date(Date.now() - 60_000),
    ...overrides,
  };
}

function createDeps(
  payload: Record<string, unknown>,
  session: SessionEntity | null = createSession({
    userId: (payload['sub'] as string) ?? 'user-1',
  })
) {
  const tokenService = {
    verifyRefreshToken: vi.fn().mockResolvedValue(ok(payload)),
    generateTokens: vi
      .fn()
      .mockResolvedValue(ok({ accessToken: 'at', refreshToken: 'rt' })),
  } as unknown as TokenService;

  const sessionRepository = {
    findByRefreshTokenHash: vi.fn().mockResolvedValue(session),
    rotate: vi.fn().mockResolvedValue(ok('rotated')),
    deleteById: vi.fn().mockResolvedValue(undefined),
    deleteByFamilyId: vi.fn().mockResolvedValue(true),
    deleteAllByUserId: vi.fn().mockResolvedValue(undefined),
  } as unknown as SessionRepository;

  const userRepository = {
    findById: vi
      .fn()
      .mockResolvedValue({ id: payload['sub'], email: payload['email'] }),
  } as unknown as UserRepository;

  const eventEmitter = { emit: vi.fn() } as unknown as EventEmitter2;

  return { tokenService, sessionRepository, userRepository, eventEmitter };
}

const WEB_PAYLOAD = {
  sub: 'user-1',
  email: 'u@example.com',
  familyId: 'fam-1',
};

function createHandler(deps: ReturnType<typeof createDeps>) {
  return new RefreshTokensHandler(
    deps.userRepository,
    deps.tokenService,
    deps.sessionRepository,
    tokenHasher,
    deps.eventEmitter
  );
}

describe('RefreshTokensHandler', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('replaces the presented session with a successor in the same family', async () => {
    const deps = createDeps(WEB_PAYLOAD);
    const handler = createHandler(deps);

    const result = await handler.execute('refresh-token');

    expect(result._unsafeUnwrap()).toEqual({
      accessToken: 'at',
      refreshToken: 'rt',
    });
    expect(deps.sessionRepository.rotate).toHaveBeenCalledExactlyOnceWith({
      presentedTokenHash: 'hash',
      graceMs: 30_000,
      recoverUnconfirmed: false,
      successor: {
        userId: 'user-1',
        familyId: 'fam-1',
        refreshTokenHash: tokenHasher.hash('rt'),
        userAgent: undefined,
        ipAddress: undefined,
        expiresAt: expect.any(Date),
      },
    });
    expect(deps.eventEmitter.emit).toHaveBeenCalledOnce();
  });

  it('lets a rotated token recover only when its signed claim is native', async () => {
    const deps = createDeps({
      ...WEB_PAYLOAD,
      client: 'native',
      familyIssuedAt: Math.floor(Date.now() / 1000),
    });
    const handler = createHandler(deps);

    await handler.execute('refresh-token');

    expect(deps.sessionRepository.rotate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ recoverUnconfirmed: true })
    );
  });

  it('answers a refresh within the grace window with the new tokens', async () => {
    const deps = createDeps(WEB_PAYLOAD);
    vi.mocked(deps.sessionRepository.rotate).mockResolvedValue(ok('grace'));
    const handler = createHandler(deps);

    const result = await handler.execute('just-rotated-token');

    expect(result.isOk()).toBe(true);
    expect(deps.eventEmitter.emit).toHaveBeenCalledOnce();
  });

  it('answers a recovery with the new tokens and logs the family', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const deps = createDeps(WEB_PAYLOAD);
    vi.mocked(deps.sessionRepository.rotate).mockResolvedValue(ok('recovered'));
    const handler = createHandler(deps);

    const result = await handler.execute('token-of-a-lost-response');

    expect(result.isOk()).toBe(true);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'Recovered family fam-1: a rotated refresh token came back and its successor was never rotated.'
    );
  });

  it.each<{ rotation: RotationOutcome; warnings: string[] }>([
    { rotation: 'reused', warnings: [] },
    {
      rotation: 'missing',
      warnings: [
        'Family fam-1 of user user-1 ended while its refresh was waiting.',
      ],
    },
  ])(
    'refuses a $rotation token as reuse and announces no refresh',
    async ({ rotation, warnings }) => {
      const warn = vi
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      const deps = createDeps(WEB_PAYLOAD);
      vi.mocked(deps.sessionRepository.rotate).mockResolvedValue(ok(rotation));
      const handler = createHandler(deps);

      const result = await handler.execute('stale-rotated-token');

      expect(result._unsafeUnwrapErr().code).toBe('TOKEN_REUSE_DETECTED');
      expect(deps.sessionRepository.deleteAllByUserId).not.toHaveBeenCalled();
      expect(deps.eventEmitter.emit).not.toHaveBeenCalled();
      expect(warn.mock.calls.flat()).toEqual(warnings);
    }
  );

  it('reports the reuse of a token without a session even when the revoke fails', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const deps = createDeps(WEB_PAYLOAD, null);
    vi.mocked(deps.sessionRepository.deleteByFamilyId).mockRejectedValue(
      new Error('connection lost')
    );
    const handler = createHandler(deps);

    await expect(handler.execute('orphaned-token')).rejects.toThrow(
      'connection lost'
    );

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'Refresh token reuse (no session) for user user-1. Invalidating family fam-1.'
    );
  });

  it('invalidates the family from the token claim when no session row exists', async () => {
    const deps = createDeps(
      { sub: 'user-1', email: 'u@example.com', familyId: 'fam-7' },
      null
    );
    const handler = createHandler(deps);

    const result = await handler.execute('orphaned-token');

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().code).toBe('TOKEN_REUSE_DETECTED');
    expect(deps.sessionRepository.deleteByFamilyId).toHaveBeenCalledWith(
      'fam-7'
    );
    expect(deps.sessionRepository.deleteAllByUserId).not.toHaveBeenCalled();
  });

  it('rejects a legacy token without a family claim and no session without cascading any deletes', async () => {
    const deps = createDeps({ sub: 'user-1', email: 'u@example.com' }, null);
    const handler = createHandler(deps);

    const result = await handler.execute('legacy-orphaned-token');

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().code).toBe('INVALID_REFRESH_TOKEN');
    expect(deps.sessionRepository.deleteByFamilyId).not.toHaveBeenCalled();
    expect(deps.sessionRepository.deleteAllByUserId).not.toHaveBeenCalled();
  });

  it('propagates the isAnonymous claim into the rotated tokens', async () => {
    const deps = createDeps({
      sub: 'anon-1',
      email: 'anon@local',
      isAnonymous: true,
      familyId: 'fam-1',
    });
    const handler = createHandler(deps);

    const result = await handler.execute('refresh-token');

    expect(result.isOk()).toBe(true);
    expect(deps.tokenService.generateTokens).toHaveBeenCalledWith(
      expect.objectContaining({ value: 'anon-1' }),
      'anon@local',
      expect.objectContaining({ isAnonymous: true })
    );
  });

  it('deletes an expired session and rejects without rotating tokens', async () => {
    const deps = createDeps(
      { sub: 'user-1', email: 'u@example.com', familyId: 'fam-1' },
      createSession({ expiresAt: new Date(Date.now() - 1_000) })
    );
    const handler = createHandler(deps);

    const result = await handler.execute('expired-session-token');

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().code).toBe('SESSION_EXPIRED');
    expect(deps.sessionRepository.deleteById).toHaveBeenCalledWith('s1');
    expect(deps.sessionRepository.deleteByFamilyId).not.toHaveBeenCalled();
    expect(deps.sessionRepository.deleteAllByUserId).not.toHaveBeenCalled();
    expect(deps.tokenService.generateTokens).not.toHaveBeenCalled();
  });

  it('returns the signing error without rotating the session', async () => {
    const deps = createDeps(WEB_PAYLOAD);
    const failure = AuthErrors.internalError('signing key unavailable');
    vi.mocked(deps.tokenService.generateTokens).mockResolvedValue(err(failure));
    const handler = createHandler(deps);

    const result = await handler.execute('refresh-token');

    expect(result._unsafeUnwrapErr()).toBe(failure);
    expect(deps.sessionRepository.rotate).not.toHaveBeenCalled();
  });

  it('returns the storage error instead of the tokens it signed', async () => {
    const deps = createDeps(WEB_PAYLOAD);
    const failure = AuthErrors.internalError('db unavailable');
    vi.mocked(deps.sessionRepository.rotate).mockResolvedValue(err(failure));
    const handler = createHandler(deps);

    const result = await handler.execute('refresh-token');

    expect(result._unsafeUnwrapErr()).toBe(failure);
    expect(deps.eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('does not flag registered users as anonymous', async () => {
    const deps = createDeps({
      sub: 'user-1',
      email: 'u@example.com',
      familyId: 'fam-1',
    });
    const handler = createHandler(deps);

    const result = await handler.execute('refresh-token');

    expect(result.isOk()).toBe(true);
    const call = vi.mocked(deps.tokenService.generateTokens).mock.calls[0];
    expect(call?.[2]).not.toHaveProperty('isAnonymous');
  });

  describe('session lifetime', () => {
    const NOW_SECONDS = 1_797_768_000;
    const DAY_SECONDS = 24 * 60 * 60;

    beforeEach(() => {
      vi.useFakeTimers({
        toFake: ['Date'],
        now: new Date('2026-12-20T12:00:00.000Z'),
      });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('refuses a native family past its absolute lifetime', async () => {
      const deps = createDeps({
        sub: 'user-1',
        email: 'u@example.com',
        familyId: 'fam-1',
        client: 'native',
        familyIssuedAt: NOW_SECONDS - 91 * DAY_SECONDS,
      });
      const handler = createHandler(deps);

      const result = await handler.execute('aged-native-token');

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().code).toBe('SESSION_EXPIRED');
      expect(deps.sessionRepository.deleteByFamilyId).toHaveBeenCalledWith(
        'fam-1'
      );
      expect(deps.tokenService.generateTokens).not.toHaveBeenCalled();
      expect(deps.sessionRepository.rotate).not.toHaveBeenCalled();
    });

    it('refuses a native token that carries no family start', async () => {
      const deps = createDeps({
        sub: 'user-1',
        email: 'u@example.com',
        familyId: 'fam-1',
        client: 'native',
      });
      const handler = createHandler(deps);

      const result = await handler.execute('startless-native-token');

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().code).toBe('SESSION_EXPIRED');
      expect(deps.sessionRepository.deleteByFamilyId).toHaveBeenCalledWith(
        'fam-1'
      );
      expect(deps.tokenService.generateTokens).not.toHaveBeenCalled();
    });

    it('keeps the native client and the original family start across rotation', async () => {
      const familyIssuedAt = NOW_SECONDS - 10 * DAY_SECONDS;
      const expiresAt = new Date('2027-01-19T12:00:00.000Z');
      const deps = createDeps({
        sub: 'user-1',
        email: 'u@example.com',
        familyId: 'fam-1',
        client: 'native',
        familyIssuedAt,
      });
      const handler = createHandler(deps);

      const result = await handler.execute('native-token');

      expect(result.isOk()).toBe(true);
      expect(deps.tokenService.generateTokens).toHaveBeenCalledWith(
        expect.objectContaining({ value: 'user-1' }),
        'u@example.com',
        {
          familyId: 'fam-1',
          client: 'native',
          familyIssuedAt,
          refreshExpiresAt: expiresAt,
        }
      );
      expect(deps.sessionRepository.rotate).toHaveBeenCalledWith(
        expect.objectContaining({
          successor: expect.objectContaining({ familyId: 'fam-1', expiresAt }),
        })
      );
    });

    it('keeps a web refresh at a seven-day session with no native claims', async () => {
      const deps = createDeps({
        sub: 'user-1',
        email: 'u@example.com',
        familyId: 'fam-1',
      });
      const handler = createHandler(deps);

      const result = await handler.execute('web-token');

      expect(result.isOk()).toBe(true);
      expect(deps.tokenService.generateTokens).toHaveBeenCalledWith(
        expect.objectContaining({ value: 'user-1' }),
        'u@example.com',
        { familyId: 'fam-1' }
      );
      expect(deps.sessionRepository.rotate).toHaveBeenCalledWith(
        expect.objectContaining({
          successor: expect.objectContaining({
            expiresAt: new Date('2026-12-27T12:00:00.000Z'),
          }),
        })
      );
    });
  });
});

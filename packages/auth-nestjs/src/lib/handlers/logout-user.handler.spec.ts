import {
  AuthErrors,
  AuthEventName,
  UserLoggedOutEvent,
} from '@jovandyaz/auth/server';
import { Logger } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import { err, ok } from 'neverthrow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  SessionEntity,
  SessionRepository,
} from '../ports/session.repository';
import type { JwtPayload, TokenService } from '../ports/token.service';
import { TokenHasher } from '../services/token-hasher.service';
import { LogoutUserHandler } from './logout-user.handler';

const TEST_KEY = 'PQV5tRVJdT2jlfeIfLDEUYt4RREaWnkTZuwZ1qGf5pI=';
const REFRESH_TOKEN = 'refresh-token';
const tokenHasher = new TokenHasher(TEST_KEY);

const STORED: SessionEntity = {
  id: 's1',
  userId: 'user-1',
  familyId: 'fam-1',
  refreshTokenHash: tokenHasher.hash(REFRESH_TOKEN),
  rotatedAt: null,
  userAgent: null,
  ipAddress: null,
  expiresAt: new Date(Date.now() + 60_000),
  createdAt: new Date(),
};

const SIGNED = {
  sub: 'user-1',
  email: 'u@example.com',
  familyId: 'fam-1',
} as JwtPayload;

function setup(options: {
  stored: SessionEntity | null;
  signed?: JwtPayload;
  deleted: boolean;
}) {
  const findByRefreshTokenHash = vi.fn().mockResolvedValue(options.stored);
  const deleteByFamilyId = vi.fn().mockResolvedValue(options.deleted);
  const verifyRefreshToken = vi
    .fn()
    .mockResolvedValue(
      options.signed
        ? ok(options.signed)
        : err(AuthErrors.invalidRefreshToken())
    );
  const emit = vi.fn();
  const handler = new LogoutUserHandler(
    {
      findByRefreshTokenHash,
      deleteByFamilyId,
    } as unknown as SessionRepository,
    { verifyRefreshToken } as unknown as TokenService,
    tokenHasher,
    { emit } as unknown as EventEmitter2
  );
  return { handler, deleteByFamilyId, emit };
}

describe('LogoutUserHandler', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function expectLoggedOut(emit: ReturnType<typeof vi.fn>) {
    expect(emit).toHaveBeenCalledExactlyOnceWith(
      AuthEventName.LOGOUT,
      expect.any(UserLoggedOutEvent)
    );
    expect(emit.mock.calls[0]?.[1]).toMatchObject({ userId: 'user-1' });
    expect(warn).not.toHaveBeenCalled();
  }

  function expectNothingEnded(emit: ReturnType<typeof vi.fn>) {
    expect(emit).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'Logout attempted with a refresh token that has no matching session'
    );
  }

  it('ends the family of the stored session', async () => {
    const { handler, deleteByFamilyId, emit } = setup({
      stored: STORED,
      deleted: true,
    });

    const result = await handler.execute(REFRESH_TOKEN);

    expect(result.isOk()).toBe(true);
    expect(deleteByFamilyId).toHaveBeenCalledExactlyOnceWith('fam-1');
    expectLoggedOut(emit);
  });

  it('ends the signed family when the row is gone and the family is alive', async () => {
    const { handler, deleteByFamilyId, emit } = setup({
      stored: null,
      signed: SIGNED,
      deleted: true,
    });

    const result = await handler.execute(REFRESH_TOKEN);

    expect(result.isOk()).toBe(true);
    expect(deleteByFamilyId).toHaveBeenCalledExactlyOnceWith('fam-1');
    expectLoggedOut(emit);
  });

  it.each([
    { found: 'the row was read before', stored: STORED },
    { found: 'only the token names it', stored: null },
  ])(
    'warns instead of reporting a logout when the family is already gone and $found',
    async ({ stored }) => {
      const { handler, emit } = setup({
        stored,
        signed: SIGNED,
        deleted: false,
      });

      const result = await handler.execute(REFRESH_TOKEN);

      expect(result.isOk()).toBe(true);
      expectNothingEnded(emit);
    }
  );

  it('warns for a token signed without a family', async () => {
    const { handler, deleteByFamilyId, emit } = setup({
      stored: null,
      signed: { sub: 'user-1', email: 'u@example.com' } as JwtPayload,
      deleted: false,
    });

    const result = await handler.execute(REFRESH_TOKEN);

    expect(result.isOk()).toBe(true);
    expect(deleteByFamilyId).not.toHaveBeenCalled();
    expectNothingEnded(emit);
  });

  it('warns for a token that does not verify', async () => {
    const { handler, deleteByFamilyId, emit } = setup({
      stored: null,
      deleted: false,
    });

    const result = await handler.execute(REFRESH_TOKEN);

    expect(result.isOk()).toBe(true);
    expect(deleteByFamilyId).not.toHaveBeenCalled();
    expectNothingEnded(emit);
  });

  it('ends a session nobody received without reporting a logout', async () => {
    const { handler, deleteByFamilyId, emit } = setup({
      stored: STORED,
      deleted: true,
    });

    await handler.discard(REFRESH_TOKEN);

    expect(deleteByFamilyId).toHaveBeenCalledExactlyOnceWith('fam-1');
    expect(emit).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});

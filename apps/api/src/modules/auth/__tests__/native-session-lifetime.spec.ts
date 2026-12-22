import {
  createSessionWithTokens,
  RefreshTokensHandler,
  TokenHasher,
  type CreateSessionData,
  type RotateSessionData,
  type RotationOutcome,
  type SessionEntity,
  type SessionRepository,
  type UserEntity,
  type UserRepository,
} from '@jovandyaz/auth-nestjs';
import type { AuthDomainError } from '@jovandyaz/auth/server';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { ok, type Result } from 'neverthrow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { JwtTokenService } from '../infrastructure/security/jwt-token.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const FAMILY_START = Date.parse('2027-01-01T00:00:00.000Z');
const HASH_KEY = 'PQV5tRVJdT2jlfeIfLDEUYt4RREaWnkTZuwZ1qGf5pI=';
const CONFIG: Readonly<Record<string, string>> = {
  JWT_SECRET: 'a'.repeat(48),
  JWT_REFRESH_SECRET: 'b'.repeat(48),
  JWT_EXPIRES_IN: '15m',
  JWT_REFRESH_EXPIRES_IN: '7d',
};
const USER: UserEntity = {
  id: '00000000-0000-4000-8000-000000000901',
  email: 'native-lifetime@test.local',
  name: 'Native Lifetime',
  avatarUrl: null,
  passwordHash: null,
  emailVerifiedAt: null,
  locale: null,
  role: 'user',
  createdAt: new Date(FAMILY_START),
  updatedAt: new Date(FAMILY_START),
};

class InMemorySessionRepository implements SessionRepository {
  private readonly sessions = new Map<string, SessionEntity>();
  private created = 0;

  create(
    data: CreateSessionData
  ): Promise<Result<SessionEntity, AuthDomainError>> {
    this.created += 1;
    const session: SessionEntity = {
      id: `session-${this.created}`,
      userId: data.userId,
      familyId: data.familyId,
      refreshTokenHash: data.refreshTokenHash,
      rotatedAt: null,
      userAgent: data.userAgent ?? null,
      ipAddress: data.ipAddress ?? null,
      expiresAt: data.expiresAt,
      createdAt: new Date(),
    };
    this.sessions.set(session.id, session);
    return Promise.resolve(ok(session));
  }

  createIfPasswordUnchanged(): Promise<never> {
    throw new Error('This fake opens no session with a password');
  }

  findByRefreshTokenHash(hash: string): Promise<SessionEntity | null> {
    const match = [...this.sessions.values()].find(
      (session) => session.refreshTokenHash === hash
    );
    return Promise.resolve(match ?? null);
  }

  hasLiveSessionForFamily(familyId: string): Promise<boolean> {
    return Promise.resolve(
      this.liveSessions().some((session) => session.familyId === familyId)
    );
  }

  async rotate({
    presentedTokenHash,
    successor,
  }: RotateSessionData): Promise<Result<RotationOutcome, AuthDomainError>> {
    const presented = await this.findByRefreshTokenHash(presentedTokenHash);
    if (!presented || presented.rotatedAt) {
      throw new Error('This fake only rotates a live token');
    }
    await this.create(successor);
    this.sessions.set(presented.id, { ...presented, rotatedAt: new Date() });
    return ok('rotated');
  }

  deleteById(id: string): Promise<void> {
    this.sessions.delete(id);
    return Promise.resolve();
  }

  async deleteByFamilyId(familyId: string): Promise<boolean> {
    const before = this.sessions.size;
    await this.deleteWhere((session) => session.familyId === familyId);
    return this.sessions.size < before;
  }

  deleteAllByUserId(userId: string): Promise<void> {
    return this.deleteWhere((session) => session.userId === userId);
  }

  deleteAllByUserIdExceptFamily(
    userId: string,
    familyId: string
  ): Promise<void> {
    return this.deleteWhere(
      (session) => session.userId === userId && session.familyId !== familyId
    );
  }

  deleteExpired(now: Date): Promise<void> {
    return this.deleteWhere((session) => session.expiresAt < now);
  }

  liveSessions(): SessionEntity[] {
    const now = new Date();
    return [...this.sessions.values()].filter(
      (session) => session.rotatedAt === null && session.expiresAt > now
    );
  }

  private deleteWhere(matches: (session: SessionEntity) => boolean) {
    for (const session of this.sessions.values()) {
      if (matches(session)) {
        this.sessions.delete(session.id);
      }
    }
    return Promise.resolve();
  }
}

function createHarness() {
  const userRepository: UserRepository = {
    findByEmail: () => Promise.resolve(USER),
    findById: () => Promise.resolve(USER),
    create: () => Promise.resolve(ok(USER)),
    emailExists: () => Promise.resolve(true),
    updatePasswordHash: () => Promise.resolve(ok(undefined)),
    markEmailVerified: () => Promise.resolve(ok(undefined)),
  };
  const tokenService = new JwtTokenService(
    new JwtService(),
    new ConfigService(CONFIG)
  );
  const sessionRepository = new InMemorySessionRepository();
  const tokenHasher = new TokenHasher(HASH_KEY);
  const handler = new RefreshTokensHandler(
    userRepository,
    tokenService,
    sessionRepository,
    tokenHasher,
    new EventEmitter2()
  );
  return {
    deps: { tokenService, sessionRepository, tokenHasher },
    sessionRepository,
    handler,
  };
}

async function refreshOnDays(
  handler: RefreshTokensHandler,
  firstToken: string,
  days: readonly number[]
): Promise<string[]> {
  const outcomes: string[] = [];
  let token = firstToken;
  for (const day of days) {
    vi.setSystemTime(FAMILY_START + day * DAY_MS);
    const result = await handler.execute(token);
    if (result.isErr()) {
      outcomes.push(`day ${day}: ${result.error.code}`);
      return outcomes;
    }
    outcomes.push(`day ${day}: refreshed`);
    token = result.value.refreshToken;
  }
  return outcomes;
}

describe('native session lifetime across real token rotation', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(FAMILY_START) });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps a guest that refreshes every twenty days alive past the ninety-day cap', async () => {
    const { deps, sessionRepository, handler } = createHarness();
    const opened = await createSessionWithTokens(deps, {
      userId: USER.id,
      email: USER.email,
      isAnonymous: true,
      client: 'native',
    });

    const outcomes = await refreshOnDays(
      handler,
      opened._unsafeUnwrap().refreshToken,
      [20, 40, 60, 80, 100, 120]
    );

    expect(outcomes).toStrictEqual([
      'day 20: refreshed',
      'day 40: refreshed',
      'day 60: refreshed',
      'day 80: refreshed',
      'day 100: refreshed',
      'day 120: refreshed',
    ]);
    expect(
      sessionRepository.liveSessions().map((session) => session.expiresAt)
    ).toStrictEqual([new Date('2027-05-31T00:00:00.000Z')]);
  });

  it('refuses a registered user on the same schedule once the cap passes', async () => {
    const { deps, handler } = createHarness();
    const opened = await createSessionWithTokens(deps, {
      userId: USER.id,
      email: USER.email,
      client: 'native',
    });

    const outcomes = await refreshOnDays(
      handler,
      opened._unsafeUnwrap().refreshToken,
      [20, 40, 60, 80, 100]
    );

    expect(outcomes).toStrictEqual([
      'day 20: refreshed',
      'day 40: refreshed',
      'day 60: refreshed',
      'day 80: refreshed',
      'day 100: INVALID_REFRESH_TOKEN',
    ]);
  });

  it('refuses a guest that stays idle for more than thirty days', async () => {
    const { deps, handler } = createHarness();
    const opened = await createSessionWithTokens(deps, {
      userId: USER.id,
      email: USER.email,
      isAnonymous: true,
      client: 'native',
    });

    const outcomes = await refreshOnDays(
      handler,
      opened._unsafeUnwrap().refreshToken,
      [20, 51]
    );

    expect(outcomes).toStrictEqual([
      'day 20: refreshed',
      'day 51: INVALID_REFRESH_TOKEN',
    ]);
  });
});

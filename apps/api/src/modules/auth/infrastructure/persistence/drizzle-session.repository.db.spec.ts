import { setTimeout as delay } from 'node:timers/promises';

import { AuthErrorCodes } from '@jovandyaz/auth/server';
import { Logger } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { eq, inArray } from 'drizzle-orm';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { validateEnv } from '../../../../config/env.config';
import {
  DATABASE_CONNECTION,
  DatabaseModule,
  sessions,
  users,
  type Database,
} from '../../../../database';
import { isUniqueViolation } from '../../../../database/unique-violation';
import { DB_AVAILABLE } from '../../../../test-support/database';
import { LockStage } from '../../../../test-support/lock-stage';
import { DrizzleSessionRepository } from './drizzle-session.repository';

const DB_USER_ID = '00000000-0000-4000-8000-000000000161';
const OTHER_USER_ID = '00000000-0000-4000-8000-000000000162';
const CURRENT_FAMILY_ID = '00000000-0000-4000-8000-000000000171';
const STALE_FAMILY_ID = '00000000-0000-4000-8000-000000000172';
const OTHER_USER_FAMILY_ID = '00000000-0000-4000-8000-000000000173';
const MISSING_USER_ID = '00000000-0000-4000-8000-000000000f11';
const SECRET_REFRESH_TOKEN_HASH = 'sentinel-refresh-token-hash';
const SECRET_USER_AGENT = 'sentinel-user-agent';
const SECRET_IP_ADDRESS = '203.0.113.77';
const SESSION_EXPIRES_AT = new Date('2099-01-01T00:00:00.000Z');
const REFRESH_TOKEN_HASH_INDEX = 'sessions_refresh_token_hash_idx';
const COLLIDING_HASH = 'colliding-refresh-token-hash';
const HANG_AFTER_MS = 8_000;

describe.runIf(DB_AVAILABLE)('DrizzleSessionRepository (database)', () => {
  let moduleRef: TestingModule;
  let db: Database;
  let repo: DrizzleSessionRepository;

  const createSession = (userId: string, familyId: string, hash: string) =>
    repo.create({
      userId,
      familyId,
      refreshTokenHash: hash,
      expiresAt: SESSION_EXPIRES_AT,
    });

  const insertSessionRow = (refreshTokenHash: string) =>
    db.insert(sessions).values({
      userId: DB_USER_ID,
      familyId: CURRENT_FAMILY_ID,
      refreshTokenHash,
      expiresAt: SESSION_EXPIRES_AT,
    });

  const failingOn = (operation: 'update' | 'delete') =>
    ({
      transaction: (work: Parameters<Database['transaction']>[0]) =>
        db.transaction((tx) =>
          work(
            new Proxy(tx, {
              get: (target, property) => {
                if (property === operation) {
                  throw new Error('connection lost');
                }
                return Reflect.get(target, property);
              },
            })
          )
        ),
    }) as unknown as Database;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          validate: validateEnv,
          envFilePath: ['.env.local', '.env'],
        }),
        DatabaseModule,
      ],
    }).compile();
    db = moduleRef.get<Database>(DATABASE_CONNECTION);
    repo = new DrizzleSessionRepository(db);

    await db
      .insert(users)
      .values([
        {
          id: DB_USER_ID,
          email: `e-${DB_USER_ID}@test.local`,
          name: 'Session Subject',
          isAnonymous: false,
        },
        {
          id: OTHER_USER_ID,
          email: `e-${OTHER_USER_ID}@test.local`,
          name: 'Session Bystander',
          isAnonymous: false,
        },
      ])
      .onConflictDoNothing();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db
      .delete(sessions)
      .where(inArray(sessions.userId, [DB_USER_ID, OTHER_USER_ID]));
  });

  afterAll(async () => {
    await db
      .delete(users)
      .where(inArray(users.id, [DB_USER_ID, OTHER_USER_ID]));
    await moduleRef.close();
  });

  it('deletes the user sessions outside the kept family, leaving other users untouched', async () => {
    const kept = await createSession(
      DB_USER_ID,
      CURRENT_FAMILY_ID,
      'kept-hash'
    );
    const keptSibling = await createSession(
      DB_USER_ID,
      CURRENT_FAMILY_ID,
      'kept-sibling-hash'
    );
    const stale = await createSession(
      DB_USER_ID,
      STALE_FAMILY_ID,
      'stale-hash'
    );
    const bystander = await createSession(
      OTHER_USER_ID,
      OTHER_USER_FAMILY_ID,
      'bystander-hash'
    );

    await repo.deleteAllByUserIdExceptFamily(DB_USER_ID, CURRENT_FAMILY_ID);

    const remaining = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(inArray(sessions.userId, [DB_USER_ID, OTHER_USER_ID]));

    expect(remaining.map((row) => row.id).sort()).toEqual(
      [
        kept._unsafeUnwrap().id,
        keptSibling._unsafeUnwrap().id,
        bystander._unsafeUnwrap().id,
      ].sort()
    );
    expect(remaining).not.toContainEqual({ id: stale._unsafeUnwrap().id });
  });

  it('leaves nothing behind when the kept family has no sessions', async () => {
    await createSession(DB_USER_ID, STALE_FAMILY_ID, 'stale-hash');

    await repo.deleteAllByUserIdExceptFamily(DB_USER_ID, CURRENT_FAMILY_ID);

    const remaining = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.userId, DB_USER_ID));

    expect(remaining).toEqual([]);
  });

  it('tells whether the family still had a session to delete', async () => {
    await createSession(DB_USER_ID, CURRENT_FAMILY_ID, 'family-hash');

    expect(await repo.deleteByFamilyId(CURRENT_FAMILY_ID)).toBe(true);
    expect(await repo.deleteByFamilyId(CURRENT_FAMILY_ID)).toBe(false);
  });

  it('deletes only the sessions that expired before the given instant', async () => {
    const insertExpiringAt = (refreshTokenHash: string, expiresAt: Date) =>
      db.insert(sessions).values({
        userId: DB_USER_ID,
        familyId: CURRENT_FAMILY_ID,
        refreshTokenHash,
        expiresAt,
      });
    await insertExpiringAt('expired', new Date('2000-01-01T00:00:00.000Z'));
    await insertExpiringAt('unexpired', new Date('2000-01-03T00:00:00.000Z'));

    await repo.deleteExpired(new Date('2000-01-02T00:00:00.000Z'));

    const remaining = await db
      .select({ hash: sessions.refreshTokenHash })
      .from(sessions)
      .where(eq(sessions.userId, DB_USER_ID));
    expect(remaining).toEqual([{ hash: 'unexpired' }]);
  });

  it('stores no successor when the presented session cannot be stamped', async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await createSession(DB_USER_ID, CURRENT_FAMILY_ID, 'presented-hash');
    const rotation = await new DrizzleSessionRepository(
      failingOn('update')
    ).rotate({
      presentedTokenHash: 'presented-hash',
      graceMs: 30_000,
      recoverUnconfirmed: true,
      successor: {
        userId: DB_USER_ID,
        familyId: CURRENT_FAMILY_ID,
        refreshTokenHash: 'successor-hash',
        expiresAt: SESSION_EXPIRES_AT,
      },
    });

    expect(rotation.isErr()).toBe(true);
    const stored = await db
      .select({ hash: sessions.refreshTokenHash })
      .from(sessions)
      .where(eq(sessions.familyId, CURRENT_FAMILY_ID));
    expect(stored).toEqual([{ hash: 'presented-hash' }]);
  });

  it.each([
    { revoke: 'succeeds', database: () => db, left: 0 },
    { revoke: 'fails', database: () => failingOn('delete'), left: 1 },
  ])(
    'reports a reused token when the revoke $revoke',
    async ({ database, left }) => {
      const warn = vi
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      await insertSessionRow('presented-hash');
      await db
        .update(sessions)
        .set({ rotatedAt: new Date(Date.now() - 60_000) })
        .where(eq(sessions.familyId, CURRENT_FAMILY_ID));

      const rotation = await new DrizzleSessionRepository(database()).rotate({
        presentedTokenHash: 'presented-hash',
        graceMs: 30_000,
        recoverUnconfirmed: false,
        successor: {
          userId: DB_USER_ID,
          familyId: CURRENT_FAMILY_ID,
          refreshTokenHash: 'successor-hash',
          expiresAt: SESSION_EXPIRES_AT,
        },
      });

      expect(rotation.isErr()).toBe(left > 0);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        `Refresh token reuse for user ${DB_USER_ID}. Invalidating family ${CURRENT_FAMILY_ID}.`
      );
      const stored = await db
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.familyId, CURRENT_FAMILY_ID));
      expect(stored).toHaveLength(left);
    }
  );

  it.each([
    { family: 'still alive', rows: ['sibling-hash'], outcome: 'reused' },
    { family: 'already gone', rows: [], outcome: 'missing' },
  ])(
    'answers $outcome for a deleted token whose family is $family',
    async ({ rows, outcome }) => {
      const warn = vi
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      await Promise.all(rows.map(insertSessionRow));

      const rotation = await repo.rotate({
        presentedTokenHash: 'deleted-hash',
        graceMs: 30_000,
        recoverUnconfirmed: true,
        successor: {
          userId: DB_USER_ID,
          familyId: CURRENT_FAMILY_ID,
          refreshTokenHash: 'successor-hash',
          expiresAt: SESSION_EXPIRES_AT,
        },
      });

      expect(rotation._unsafeUnwrap()).toBe(outcome);
      expect(warn).toHaveBeenCalledTimes(rows.length);
      const stored = await db
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.familyId, CURRENT_FAMILY_ID));
      expect(stored).toEqual([]);
    }
  );

  it('leaves the presented session live when its successor cannot be stored', async () => {
    const log = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    await createSession(DB_USER_ID, CURRENT_FAMILY_ID, 'presented-hash');
    await createSession(DB_USER_ID, STALE_FAMILY_ID, COLLIDING_HASH);

    const rotation = await repo.rotate({
      presentedTokenHash: 'presented-hash',
      graceMs: 30_000,
      recoverUnconfirmed: true,
      successor: {
        userId: DB_USER_ID,
        familyId: CURRENT_FAMILY_ID,
        refreshTokenHash: COLLIDING_HASH,
        expiresAt: SESSION_EXPIRES_AT,
      },
    });

    expect(rotation._unsafeUnwrapErr()).toEqual({
      code: AuthErrorCodes.INTERNAL_ERROR,
      message: 'Failed to rotate session',
    });
    expect(await repo.findByRefreshTokenHash('presented-hash')).toMatchObject({
      rotatedAt: null,
    });
    expect(JSON.stringify(log.mock.calls)).toContain(REFRESH_TOKEN_HASH_INDEX);
    expect(JSON.stringify(log.mock.calls)).not.toContain(COLLIDING_HASH);
  });

  it(
    'gives up a rotation that cannot get its locks, and lets a revocation wait for them',
    async () => {
      vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      await insertSessionRow('presented-hash');
      await db.insert(sessions).values({
        userId: OTHER_USER_ID,
        familyId: OTHER_USER_FAMILY_ID,
        refreshTokenHash: 'reused-hash',
        rotatedAt: new Date(Date.now() - 60_000),
        expiresAt: SESSION_EXPIRES_AT,
      });
      const stage = new LockStage(
        moduleRef.get(ConfigService).getOrThrow<string>('DATABASE_URL')
      );
      const lock = await stage.hold(async (tx) => {
        await tx`SELECT id FROM users WHERE id = ${DB_USER_ID} FOR UPDATE`;
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${CURRENT_FAMILY_ID}, 0))`;
        await tx`SELECT id FROM sessions WHERE refresh_token_hash = 'reused-hash' FOR UPDATE`;
      });

      try {
        const revocations = Promise.allSettled([
          repo.deleteByFamilyId(CURRENT_FAMILY_ID),
          repo.deleteAllByUserId(DB_USER_ID),
          repo.deleteAllByUserIdExceptFamily(DB_USER_ID, STALE_FAMILY_ID),
        ]);
        const replay = repo.rotate({
          presentedTokenHash: 'reused-hash',
          graceMs: 30_000,
          recoverUnconfirmed: false,
          successor: {
            userId: OTHER_USER_ID,
            familyId: OTHER_USER_FAMILY_ID,
            refreshTokenHash: 'thief-hash',
            expiresAt: SESSION_EXPIRES_AT,
          },
        });
        await lock.untilQueued(4);

        const rotation = await Promise.race([
          repo.rotate({
            presentedTokenHash: 'presented-hash',
            graceMs: 30_000,
            recoverUnconfirmed: false,
            successor: {
              userId: DB_USER_ID,
              familyId: CURRENT_FAMILY_ID,
              refreshTokenHash: 'successor-hash',
              expiresAt: SESSION_EXPIRES_AT,
            },
          }),
          delay(HANG_AFTER_MS, null),
        ]);
        expect(rotation?._unsafeUnwrapErr().code).toBe(
          AuthErrorCodes.INTERNAL_ERROR
        );
        expect(
          await repo.findByRefreshTokenHash('presented-hash')
        ).toMatchObject({ rotatedAt: null });

        await lock.release();
        expect((await revocations).map(({ status }) => status)).toEqual([
          'fulfilled',
          'fulfilled',
          'fulfilled',
        ]);
        expect(await repo.findByRefreshTokenHash('presented-hash')).toBeNull();
        expect((await replay).unwrapOr('gave up')).toBe('reused');
        expect(await repo.findByRefreshTokenHash('reused-hash')).toBeNull();
      } finally {
        await lock.release();
        await stage.close();
      }
    },
    2 * HANG_AFTER_MS
  );

  describe('a session the database rejects', () => {
    const createForMissingUser = () =>
      repo.create({
        userId: MISSING_USER_ID,
        familyId: CURRENT_FAMILY_ID,
        refreshTokenHash: SECRET_REFRESH_TOKEN_HASH,
        userAgent: SECRET_USER_AGENT,
        ipAddress: SECRET_IP_ADDRESS,
        expiresAt: SESSION_EXPIRES_AT,
      });

    it('is logged by the violated constraint, never by the values it carried', async () => {
      const log = vi
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      await createForMissingUser();

      expect(log.mock.calls).toEqual([
        [
          {
            operation: 'createSession',
            userId: MISSING_USER_ID,
            errorName: 'DrizzleQueryError',
            failureCategory: 'unclassified',
            sqlState: '23503',
            table: 'sessions',
            constraint: 'sessions_user_id_users_id_fk',
          },
        ],
      ]);
      const logged = JSON.stringify(log.mock.calls);
      expect(logged).not.toContain(SECRET_REFRESH_TOKEN_HASH);
      expect(logged).not.toContain(SECRET_USER_AGENT);
      expect(logged).not.toContain(SECRET_IP_ADDRESS);
    });

    it('answers with the fixed internal error', async () => {
      vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      const rejected = await createForMissingUser();

      expect(rejected._unsafeUnwrapErr()).toEqual({
        code: AuthErrorCodes.INTERNAL_ERROR,
        message: 'Failed to create session',
      });
    });

    it('rejects a second session holding an existing refresh token hash', async () => {
      await insertSessionRow(COLLIDING_HASH);

      const outcome = await insertSessionRow(COLLIDING_HASH).catch(
        (error: unknown) => error
      );

      expect(isUniqueViolation(outcome, REFRESH_TOKEN_HASH_INDEX)).toBe(true);
    });

    it('logs a session colliding on its refresh token hash by the unique index, never by the hash', async () => {
      const log = vi
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      await createSession(DB_USER_ID, CURRENT_FAMILY_ID, COLLIDING_HASH);

      await createSession(DB_USER_ID, CURRENT_FAMILY_ID, COLLIDING_HASH);

      expect(log.mock.calls).toEqual([
        [
          {
            operation: 'createSession',
            userId: DB_USER_ID,
            errorName: 'DrizzleQueryError',
            failureCategory: 'unique_violation',
            sqlState: '23505',
            table: 'sessions',
            constraint: REFRESH_TOKEN_HASH_INDEX,
          },
        ],
      ]);
      expect(JSON.stringify(log.mock.calls)).not.toContain(COLLIDING_HASH);
    });

    it('answers a session colliding on its refresh token hash with the fixed internal error', async () => {
      vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      await createSession(DB_USER_ID, CURRENT_FAMILY_ID, COLLIDING_HASH);

      const collision = await createSession(
        DB_USER_ID,
        CURRENT_FAMILY_ID,
        COLLIDING_HASH
      );

      expect(collision._unsafeUnwrapErr()).toEqual({
        code: AuthErrorCodes.INTERNAL_ERROR,
        message: 'Failed to create session',
      });
    });
  });
});

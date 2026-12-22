import {
  createSessionWithTokens,
  LogoutUserHandler,
  RefreshTokensHandler,
  TokenHasher,
  type SessionEntity,
} from '@jovandyaz/auth-nestjs';
import { AuthErrorCodes, REFRESH_TOKEN_GRACE_MS } from '@jovandyaz/auth/server';
import type {
  AuthDomainError,
  AuthTokens,
  SessionClient,
} from '@jovandyaz/auth/server';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { Test, type TestingModule } from '@nestjs/testing';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Result } from 'neverthrow';
import postgres from 'postgres';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { validateEnv } from '../../../config/env.config';
import {
  DATABASE_CONNECTION,
  DatabaseModule,
  sessions,
  users,
  type Database,
} from '../../../database';
import { DB_AVAILABLE } from '../../../test-support/database';
import { UsersRepository } from '../../users/users.repository';
import { UsersService } from '../../users/users.service';
import { DrizzleAnonymousDataMigrationRepository } from '../infrastructure/persistence/drizzle-anonymous-data-migration.repository';
import { DrizzleSessionRepository } from '../infrastructure/persistence/drizzle-session.repository';
import { DrizzleUserRepository } from '../infrastructure/persistence/drizzle-user.repository';
import { JwtTokenService } from '../infrastructure/security/jwt-token.service';

const USER_ID = '00000000-0000-4000-8000-000000000641';
const FAMILY_ID = '00000000-0000-4000-8000-000000000642';
const OTHER_FAMILY_ID = '00000000-0000-4000-8000-000000000643';
const GUEST_ID = '00000000-0000-4000-8000-000000000644';
const EMAIL = `e-${USER_ID}@test.local`;
const ONE_SECOND_MS = 1_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const FAMILY_START = Date.parse('2027-01-01T00:00:00.000Z');
const LOCK_WAIT_TIMEOUT_MS = 5_000;
const LOCK_WAIT_POLL_MS = 10;
const REFRESHED = 'REFRESHED';
const REUSE_DETECTED = AuthErrorCodes.TOKEN_REUSE_DETECTED;

interface LogInOptions {
  client?: SessionClient;
  familyId?: string;
  familyIssuedAt?: number;
  userId?: string;
}

function outcome(result: Result<AuthTokens, AuthDomainError>): string {
  return result.isOk() ? REFRESHED : result.error.code;
}

class TwoReadBarrierSessionRepository extends DrizzleSessionRepository {
  readonly reads: (SessionEntity | null)[] = [];
  private arrivals = 0;
  private releaseReaders: () => void = () => undefined;
  private readonly bothRead = new Promise<void>((resolve) => {
    this.releaseReaders = resolve;
  });

  override async findByRefreshTokenHash(
    hash: string
  ): Promise<SessionEntity | null> {
    const session = await super
      .findByRefreshTokenHash(hash)
      .finally(() => this.arrive());
    this.reads.push(session);
    await this.bothRead;
    return session;
  }

  private arrive(): void {
    this.arrivals += 1;
    if (this.arrivals === 2) {
      this.releaseReaders();
    }
  }
}

describe.runIf(DB_AVAILABLE)('Refresh token rotation (database)', () => {
  let moduleRef: TestingModule;
  let db: Database;
  let tokenService: JwtTokenService;
  let sessionRepository: DrizzleSessionRepository;
  let tokenHasher: TokenHasher;
  let userRepository: DrizzleUserRepository;
  let handler: RefreshTokensHandler;

  const createHandler = (sessionStore: DrizzleSessionRepository) =>
    new RefreshTokensHandler(
      userRepository,
      tokenService,
      sessionStore,
      tokenHasher,
      new EventEmitter2()
    );

  const refreshToken = (result: Result<AuthTokens, AuthDomainError>) =>
    result._unsafeUnwrap().refreshToken;

  const familyTokenHashes = async () =>
    (
      await db
        .select({ hash: sessions.refreshTokenHash })
        .from(sessions)
        .where(eq(sessions.familyId, FAMILY_ID))
    ).map((row) => row.hash);

  const familySessionCount = async () => (await familyTokenHashes()).length;

  const liveTokenHashes = async () =>
    (
      await db
        .select({ hash: sessions.refreshTokenHash })
        .from(sessions)
        .where(
          and(eq(sessions.familyId, FAMILY_ID), isNull(sessions.rotatedAt))
        )
    ).map((row) => row.hash);

  const sessionsHoldingToken = async (token: string) =>
    (
      await db
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.refreshTokenHash, tokenHasher.hash(token)))
    ).length;

  const logIn = (options: LogInOptions = {}) =>
    createSessionWithTokens(
      { tokenService, sessionRepository, tokenHasher },
      { userId: USER_ID, email: EMAIL, familyId: FAMILY_ID, ...options }
    );

  const logOut = (token: string) =>
    new LogoutUserHandler(
      sessionRepository,
      tokenService,
      tokenHasher,
      new EventEmitter2()
    ).execute(token);

  const freezeClock = (now = Date.now()) =>
    vi.useFakeTimers({ toFake: ['Date'], now });

  const rotateTwiceInOneSecond = async () => {
    freezeClock();
    const first = await handler.execute(refreshToken(await logIn()));
    const second = await handler.execute(refreshToken(first));
    return { rotated: refreshToken(first), live: refreshToken(second) };
  };

  const refreshFromTwoTabsAtOnce = async (token: string) => {
    freezeClock();
    const barrier = new TwoReadBarrierSessionRepository(db);
    const overlapping = createHandler(barrier);
    const tabs = await Promise.all([
      overlapping.execute(token),
      overlapping.execute(token),
    ]);
    return { tabs, reads: barrier.reads };
  };

  const passGraceWindow = () =>
    db
      .update(sessions)
      .set({
        rotatedAt: sql`${sessions.rotatedAt} - ${REFRESH_TOKEN_GRACE_MS + ONE_SECOND_MS} * interval '1 millisecond'`,
      })
      .where(and(eq(sessions.userId, USER_ID), isNotNull(sessions.rotatedAt)));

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
    const config = moduleRef.get(ConfigService);

    tokenService = new JwtTokenService(new JwtService(), config);
    sessionRepository = new DrizzleSessionRepository(db);
    tokenHasher = new TokenHasher(config.getOrThrow('TOKEN_HASH_KEY'));
    userRepository = new DrizzleUserRepository(
      new UsersService(new UsersRepository(db))
    );
    handler = createHandler(sessionRepository);

    await db
      .insert(users)
      .values({
        id: USER_ID,
        email: EMAIL,
        name: 'Rotation Subject',
        isAnonymous: false,
      })
      .onConflictDoNothing();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await db.delete(sessions).where(eq(sessions.userId, USER_ID));
  });

  afterAll(async () => {
    await db.delete(users).where(eq(users.id, USER_ID));
    await moduleRef.close();
  });

  it('keeps the live token valid past the grace window', async () => {
    const { live } = await rotateTwiceInOneSecond();
    await passGraceWindow();

    expect(outcome(await handler.execute(live))).toBe(REFRESHED);
  });

  it('rejects the rotated token replayed past the grace window and revokes its family', async () => {
    const { rotated } = await rotateTwiceInOneSecond();
    await passGraceWindow();

    expect(outcome(await handler.execute(rotated))).toBe(REUSE_DETECTED);
    expect(await familySessionCount()).toBe(0);
  });

  it('rejects the rotated token replayed after its session was pruned and revokes its family', async () => {
    const { rotated, live } = await rotateTwiceInOneSecond();
    await passGraceWindow();
    expect(outcome(await handler.execute(live))).toBe(REFRESHED);
    expect(await sessionsHoldingToken(rotated)).toBe(0);

    expect(outcome(await handler.execute(rotated))).toBe(REUSE_DETECTED);
    expect(await familySessionCount()).toBe(0);
  });

  it('issues distinct live tokens to two tabs whose refreshes both read the session before either rotated it', async () => {
    const { tabs, reads } = await refreshFromTwoTabsAtOnce(
      refreshToken(await logIn())
    );

    expect(reads.map((session) => session?.rotatedAt)).toEqual([null, null]);
    expect(tabs.map(outcome)).toEqual([REFRESHED, REFRESHED]);
    expect(refreshToken(tabs[0])).not.toBe(refreshToken(tabs[1]));
    const hashes = await familyTokenHashes();
    expect(hashes).toHaveLength(1 + tabs.length);
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it('detects reuse of the token two overlapping tabs rotated once the prune removed its session', async () => {
    const original = refreshToken(await logIn());
    const { tabs } = await refreshFromTwoTabsAtOnce(original);
    await passGraceWindow();
    expect(outcome(await handler.execute(refreshToken(tabs[0])))).toBe(
      REFRESHED
    );
    expect(await sessionsHoldingToken(original)).toBe(0);

    expect(outcome(await handler.execute(original))).toBe(REUSE_DETECTED);
    expect(await familySessionCount()).toBe(0);
  });

  it("detects reuse of the first tab's rotated token after a second tab refreshed the same login token through the grace window", async () => {
    const login = await logIn();
    const firstTab = await handler.execute(refreshToken(login));
    const secondTab = await handler.execute(refreshToken(login));
    expect(outcome(secondTab)).toBe(REFRESHED);
    const next = await handler.execute(refreshToken(firstTab));
    await passGraceWindow();
    expect(outcome(await handler.execute(refreshToken(next)))).toBe(REFRESHED);

    expect(outcome(await handler.execute(refreshToken(firstTab)))).toBe(
      REUSE_DETECTED
    );
    expect(await familySessionCount()).toBe(0);
  });

  describe('a native session whose rotated token comes back', () => {
    const rotateLosingResponse = async (options: LogInOptions = {}) => {
      const predecessor = refreshToken(
        await logIn({ client: 'native', ...options })
      );
      const lost = refreshToken(await handler.execute(predecessor));
      await passGraceWindow();
      return { predecessor, lost };
    };

    it('recovers past the grace window while its successor was never used', async () => {
      const { predecessor } = await rotateLosingResponse();

      const recovered = await handler.execute(predecessor);

      expect(outcome(recovered)).toBe(REFRESHED);
      expect(await liveTokenHashes()).toEqual([
        tokenHasher.hash(refreshToken(recovered)),
      ]);
    });

    it('revokes the family once the successor has been rotated', async () => {
      const predecessor = refreshToken(await logIn({ client: 'native' }));
      const successor = refreshToken(await handler.execute(predecessor));
      expect(outcome(await handler.execute(successor))).toBe(REFRESHED);
      await passGraceWindow();
      expect(await sessionsHoldingToken(predecessor)).toBe(1);

      expect(outcome(await handler.execute(predecessor))).toBe(REUSE_DETECTED);
      expect(await familySessionCount()).toBe(0);
    });

    it('revokes the family when another of its tokens was rotated at the same instant', async () => {
      const { predecessor, lost } = await rotateLosingResponse();
      await db
        .update(sessions)
        .set({
          rotatedAt: sql`(${db
            .select({ rotatedAt: sessions.rotatedAt })
            .from(sessions)
            .where(
              eq(sessions.refreshTokenHash, tokenHasher.hash(predecessor))
            )})`,
        })
        .where(eq(sessions.refreshTokenHash, tokenHasher.hash(lost)));

      expect(outcome(await handler.execute(predecessor))).toBe(REUSE_DETECTED);
      expect(await familySessionCount()).toBe(0);
    });

    it('keeps the stored successor live when a second recovery follows within the grace window', async () => {
      const { predecessor } = await rotateLosingResponse();
      const stored = refreshToken(await handler.execute(predecessor));

      expect(outcome(await handler.execute(predecessor))).toBe(REFRESHED);

      expect(outcome(await handler.execute(stored))).toBe(REFRESHED);
    });

    it('revokes the family when the successor a recovery replaced is presented', async () => {
      const { predecessor, lost } = await rotateLosingResponse();
      expect(outcome(await handler.execute(predecessor))).toBe(REFRESHED);
      expect(await sessionRepository.hasLiveSessionForFamily(FAMILY_ID)).toBe(
        true
      );

      expect(outcome(await handler.execute(lost))).toBe(REUSE_DETECTED);
      expect(await familySessionCount()).toBe(0);
    });

    it('does not notice a thief who rotated the current token once before its owner did', async () => {
      const current = refreshToken(await logIn({ client: 'native' }));
      const thief = refreshToken(await handler.execute(current));
      await passGraceWindow();

      const owner = await handler.execute(current);

      expect(outcome(owner)).toBe(REFRESHED);
      expect(await liveTokenHashes()).toEqual([
        tokenHasher.hash(refreshToken(owner)),
      ]);
      expect(await sessionsHoldingToken(thief)).toBe(0);
    });

    it('revokes the family for a token without the native claim', async () => {
      const { predecessor } = await rotateLosingResponse({ client: 'web' });

      expect(outcome(await handler.execute(predecessor))).toBe(REUSE_DETECTED);
      expect(await familySessionCount()).toBe(0);
    });

    it('recovers after another family has refreshed past the grace window', async () => {
      const { predecessor } = await rotateLosingResponse();
      const other = await logIn({ familyId: OTHER_FAMILY_ID });
      const next = await handler.execute(refreshToken(other));
      expect(outcome(await handler.execute(refreshToken(next)))).toBe(
        REFRESHED
      );

      expect(outcome(await handler.execute(predecessor))).toBe(REFRESHED);
    });

    it('ends the family when the app logs out with it', async () => {
      const { predecessor } = await rotateLosingResponse();

      await logOut(predecessor);

      expect(await familySessionCount()).toBe(0);
    });

    it('ends the family when the owner logs out with the successor a recovery replaced', async () => {
      const { predecessor, lost } = await rotateLosingResponse();
      expect(outcome(await handler.execute(predecessor))).toBe(REFRESHED);

      await logOut(lost);

      expect(await familySessionCount()).toBe(0);
    });

    it('ignores a logout whose token was not signed by this API', async () => {
      const { predecessor } = await rotateLosingResponse();
      const [header, payload] = predecessor.split('.');

      await logOut(`${header}.${payload}.forged`);

      expect(await familySessionCount()).toBe(2);
    });

    it('does not recover a token past its own expiry', async () => {
      freezeClock(FAMILY_START);
      const predecessor = refreshToken(await logIn({ client: 'native' }));
      vi.setSystemTime(FAMILY_START + 29 * DAY_MS);
      const lost = refreshToken(await handler.execute(predecessor));
      await passGraceWindow();
      vi.setSystemTime(FAMILY_START + 31 * DAY_MS);

      expect(outcome(await handler.execute(predecessor))).toBe(
        AuthErrorCodes.INVALID_REFRESH_TOKEN
      );
      expect(await liveTokenHashes()).toEqual([tokenHasher.hash(lost)]);
    });

    it('keeps the ninety-day cap when it recovers on day eighty-nine', async () => {
      freezeClock(FAMILY_START + 69 * DAY_MS);
      const predecessor = refreshToken(
        await logIn({
          client: 'native',
          familyIssuedAt: FAMILY_START / ONE_SECOND_MS,
        })
      );
      vi.setSystemTime(FAMILY_START + 89 * DAY_MS);
      await handler.execute(predecessor);
      await passGraceWindow();

      expect(outcome(await handler.execute(predecessor))).toBe(REFRESHED);

      const live = await db
        .select({ expiresAt: sessions.expiresAt })
        .from(sessions)
        .where(
          and(eq(sessions.familyId, FAMILY_ID), isNull(sessions.rotatedAt))
        );
      expect(live).toEqual([
        { expiresAt: new Date(FAMILY_START + 90 * DAY_MS) },
      ]);
    });
  });

  describe('two requests at once on one family', () => {
    let holder: postgres.Sql;
    let observer: postgres.Sql;

    beforeAll(() => {
      const databaseUrl = moduleRef
        .get(ConfigService)
        .getOrThrow<string>('DATABASE_URL');
      holder = postgres(databaseUrl, { max: 1 });
      observer = postgres(databaseUrl, { max: 1 });
    });

    afterAll(async () => {
      await holder.end();
      await observer.end();
    });

    const requestsQueuedBehind = async (pid: number): Promise<number> => {
      const [row] = await observer<{ waiting: number }[]>`
        WITH RECURSIVE queued AS (
          SELECT ${pid}::int AS pid
          UNION
          SELECT activity.pid
          FROM pg_stat_activity activity
          JOIN queued ON queued.pid = ANY(pg_blocking_pids(activity.pid))
        )
        SELECT count(*)::int - 1 AS waiting FROM queued`;
      return row?.waiting ?? 0;
    };

    /** Holds the row of `token` until both requests wait on a lock, `first` ahead of `second`. */
    const overlapOnRowOf = async <A, B>(
      token: string,
      first: () => Promise<A>,
      second: () => Promise<B>
    ): Promise<[A, B]> => {
      const held = Promise.withResolvers<number>();
      const release = Promise.withResolvers<undefined>();
      const holding = holder.begin(async (tx) => {
        const [backend] = await tx<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid
          FROM sessions
          WHERE refresh_token_hash = ${tokenHasher.hash(token)}
          FOR UPDATE`;
        held.resolve(backend?.pid ?? 0);
        await release.promise;
      });
      const pid = await held.promise;
      const waitForQueued = (count: number) =>
        vi.waitFor(
          async () => expect(await requestsQueuedBehind(pid)).toBe(count),
          { timeout: LOCK_WAIT_TIMEOUT_MS, interval: LOCK_WAIT_POLL_MS }
        );
      try {
        const firstRequest = first();
        await waitForQueued(1);
        const secondRequest = second();
        await waitForQueued(2);
        release.resolve(undefined);
        return await Promise.all([firstRequest, secondRequest]);
      } finally {
        release.resolve(undefined);
        await holding;
      }
    };

    it('a logout concurrent with a rotation leaves no live session', async () => {
      const token = refreshToken(await logIn());

      await overlapOnRowOf(
        token,
        () => handler.execute(token),
        () => logOut(token)
      );

      expect(await liveTokenHashes()).toEqual([]);
    });

    it.each(['predecessor', 'successor'] as const)(
      'a predecessor replayed while its successor rotates never forks the family (%s row contended)',
      async (contended) => {
        const predecessor = refreshToken(await logIn({ client: 'native' }));
        const successor = refreshToken(await handler.execute(predecessor));
        await passGraceWindow();
        const replay = () => handler.execute(predecessor);
        const rotate = () => handler.execute(successor);

        const results =
          contended === 'predecessor'
            ? await overlapOnRowOf(predecessor, replay, rotate)
            : await overlapOnRowOf(successor, rotate, replay);

        expect(results.map(outcome)).toEqual([REFRESHED, REUSE_DETECTED]);
        expect(await liveTokenHashes()).toEqual([]);
      }
    );

    it.each([
      {
        revocation: 'every session of the user',
        revoke: () => sessionRepository.deleteAllByUserId(USER_ID),
      },
      {
        revocation: 'every session outside another family',
        revoke: () =>
          sessionRepository.deleteAllByUserIdExceptFamily(
            USER_ID,
            OTHER_FAMILY_ID
          ),
      },
    ])(
      'a rotation concurrent with the revocation of $revocation leaves no live session',
      async ({ revoke }) => {
        const rotatedFirst = refreshToken(await logIn());
        await overlapOnRowOf(
          rotatedFirst,
          () => handler.execute(rotatedFirst),
          revoke
        );
        expect(await liveTokenHashes()).toEqual([]);

        const revokedFirst = refreshToken(await logIn());
        const [, rotation] = await overlapOnRowOf(revokedFirst, revoke, () =>
          handler.execute(revokedFirst)
        );
        expect(outcome(rotation)).toBe(REUSE_DETECTED);
        expect(await liveTokenHashes()).toEqual([]);
      }
    );

    describe('while the guest is merged into an account', () => {
      let token: string;

      const merge = () =>
        new DrizzleAnonymousDataMigrationRepository(db).migrateAnonymousData(
          GUEST_ID,
          USER_ID
        );
      const rotate = () => handler.execute(token);

      beforeEach(async () => {
        await db.insert(users).values({
          id: GUEST_ID,
          email: `e-${GUEST_ID}@test.local`,
          name: 'Merged Guest',
          isAnonymous: true,
        });
        token = refreshToken(
          await logIn({ client: 'native', userId: GUEST_ID })
        );
      });

      afterEach(async () => {
        await db.delete(users).where(eq(users.id, GUEST_ID));
      });

      it('lets a merge wait out the rotation instead of deadlocking it', async () => {
        const [rotation] = await overlapOnRowOf(token, rotate, merge);

        expect(outcome(rotation)).toBe(REFRESHED);
        expect(await familySessionCount()).toBe(0);
      });

      it('refuses a rotation that waited out the merge', async () => {
        const [, rotation] = await overlapOnRowOf(token, merge, rotate);

        expect(outcome(rotation)).toBe(REUSE_DETECTED);
        expect(await familySessionCount()).toBe(0);
      });
    });
  });
});

import {
  LoginUserHandler,
  ResetPasswordHandler,
  TokenHasher,
  type LoginUserOutput,
} from '@jovandyaz/auth-nestjs';
import { AuthErrorCodes } from '@jovandyaz/auth/server';
import type { AuthDomainError } from '@jovandyaz/auth/server';
import { Logger } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { Test, type TestingModule } from '@nestjs/testing';
import { hash } from 'bcryptjs';
import { eq } from 'drizzle-orm';
import type { Result } from 'neverthrow';
import type { TransactionSql } from 'postgres';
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
import { LockStage } from '../../../test-support/lock-stage';
import { UsersRepository } from '../../users/users.repository';
import { UsersService } from '../../users/users.service';
import { DrizzlePasswordResetTokenRepository } from '../infrastructure/persistence/drizzle-password-reset-token.repository';
import { DrizzleSessionRepository } from '../infrastructure/persistence/drizzle-session.repository';
import { DrizzleUserRepository } from '../infrastructure/persistence/drizzle-user.repository';
import { BcryptPasswordHasher } from '../infrastructure/security/bcrypt-password-hasher';
import { JwtTokenService } from '../infrastructure/security/jwt-token.service';

const USER_ID = '00000000-0000-4000-8000-000000000661';
const FAMILY_ID = '00000000-0000-4000-8000-000000000662';
const EMAIL = `e-${USER_ID}@test.local`;
const OLD_PASSWORD = 'OldPassw0rd!';
const NEW_PASSWORD = 'NewPassw0rd!';
const RESET_TOKEN = 'password-reset-token';
const OPEN_SESSION_HASH = 'password-reset-open-session';
const OPENED = 'OPENED';

const outcome = (login: Result<LoginUserOutput, AuthDomainError>) =>
  login.isOk() ? OPENED : login.error.code;

describe.runIf(DB_AVAILABLE)('password reset (database)', () => {
  let moduleRef: TestingModule;
  let db: Database;
  let stage: LockStage;
  let sessionRepository: DrizzleSessionRepository;
  let resetTokens: DrizzlePasswordResetTokenRepository;
  let tokenHasher: TokenHasher;
  let loginHandler: LoginUserHandler;
  let resetHandler: ResetPasswordHandler;

  const verify = async (password: string) =>
    (
      await loginHandler.validateCredentials({ email: EMAIL, password })
    )._unsafeUnwrap();

  const reset = async () => {
    const result = await resetHandler.execute({
      token: RESET_TOKEN,
      newPassword: NEW_PASSWORD,
    });
    if (result.isErr()) {
      throw result.error;
    }
  };

  const openSession = () =>
    sessionRepository.create({
      userId: USER_ID,
      familyId: FAMILY_ID,
      refreshTokenHash: OPEN_SESSION_HASH,
      expiresAt: new Date(Date.now() + 60_000),
    });

  const sessionCount = async () =>
    (
      await db
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.userId, USER_ID))
    ).length;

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
    stage = new LockStage(config.getOrThrow<string>('DATABASE_URL'));

    const userRepository = new DrizzleUserRepository(
      new UsersService(new UsersRepository(db))
    );
    const passwordHasher = new BcryptPasswordHasher(config);
    sessionRepository = new DrizzleSessionRepository(db);
    resetTokens = new DrizzlePasswordResetTokenRepository(db);
    tokenHasher = new TokenHasher(config.getOrThrow('TOKEN_HASH_KEY'));
    loginHandler = new LoginUserHandler(
      userRepository,
      passwordHasher,
      new JwtTokenService(new JwtService(), config),
      sessionRepository,
      tokenHasher,
      new EventEmitter2()
    );
    resetHandler = new ResetPasswordHandler(
      resetTokens,
      userRepository,
      passwordHasher,
      sessionRepository,
      tokenHasher,
      new EventEmitter2()
    );
  });

  beforeEach(async () => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    await db.insert(users).values({
      id: USER_ID,
      email: EMAIL,
      name: 'Reset Subject',
      passwordHash: await hash(OLD_PASSWORD, 4),
    });
    await resetTokens.create({
      userId: USER_ID,
      tokenHash: tokenHasher.hash(RESET_TOKEN),
      expiresAt: new Date(Date.now() + 60_000),
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.delete(users).where(eq(users.id, USER_ID));
  });

  afterAll(async () => {
    await stage.close();
    await moduleRef.close();
  });

  it('can be retried with the same link when the revoke fails', async () => {
    await openSession();
    vi.spyOn(sessionRepository, 'deleteAllByUserId').mockRejectedValueOnce(
      new Error('connection lost')
    );

    await expect(reset()).rejects.toThrow('connection lost');
    expect(await sessionCount()).toBe(1);

    await reset();
    expect(await sessionCount()).toBe(0);
    expect((await verify(NEW_PASSWORD)).id).toBe(USER_ID);
    await expect(reset()).rejects.toMatchObject({
      code: AuthErrorCodes.INVALID_RESET_TOKEN,
    });
  });

  describe('against a login that verified the old password', () => {
    it('opens a session for the password it verified', async () => {
      const login = await loginHandler.login(await verify(OLD_PASSWORD));

      expect(login._unsafeUnwrap().user).toStrictEqual({
        id: USER_ID,
        email: EMAIL,
        name: 'Reset Subject',
        avatarUrl: null,
      });
      expect(await sessionCount()).toBe(1);
    });

    it('refuses the old password verified before the reset, and accepts the new one', async () => {
      const verified = await verify(OLD_PASSWORD);
      await reset();

      const login = await loginHandler.login(verified);

      expect(outcome(login)).toBe(AuthErrorCodes.INVALID_CREDENTIALS);
      expect(await sessionCount()).toBe(0);
      expect(
        outcome(await loginHandler.login(await verify(NEW_PASSWORD)))
      ).toBe(OPENED);
    });

    it('revokes the session of a login still being stored when the reset begins', async () => {
      const verified = await verify(OLD_PASSWORD);

      const [login] = await stage.overlap(
        (tx) => tx`LOCK TABLE sessions IN SHARE MODE`,
        () => loginHandler.login(verified),
        reset
      );

      expect(outcome(login)).toBe(OPENED);
      expect(await sessionCount()).toBe(0);
    });

    it.each([
      {
        moment: 'the whole reset is one step ahead of it',
        ahead: async (tx: TransactionSql) => {
          await tx`UPDATE users SET password_hash = 'new-hash' WHERE id = ${USER_ID}`;
          await tx`SELECT id FROM users WHERE id = ${USER_ID} FOR UPDATE`;
          await tx`DELETE FROM sessions WHERE user_id = ${USER_ID}`;
        },
      },
      {
        moment: 'the new password is not committed yet',
        ahead: (tx: TransactionSql) =>
          tx`UPDATE users SET password_hash = 'new-hash' WHERE id = ${USER_ID}`,
      },
    ])(
      'refuses a login that waited for the user row when $moment',
      async ({ ahead }) => {
        const verified = await verify(OLD_PASSWORD);
        const lock = await stage.hold(ahead);

        const login = loginHandler.login(verified);
        try {
          await lock.untilQueued(1);
        } finally {
          await lock.release();
        }

        expect(outcome(await login)).toBe(AuthErrorCodes.INVALID_CREDENTIALS);
        expect(await sessionCount()).toBe(0);
      }
    );

    it('refuses a login that arrives while the reset is revoking', async () => {
      const verified = await verify(OLD_PASSWORD);
      await openSession();

      const [, login] = await stage.overlap(
        (tx) => tx`
          SELECT id FROM sessions
          WHERE refresh_token_hash = ${OPEN_SESSION_HASH}
          FOR UPDATE`,
        reset,
        () => loginHandler.login(verified),
        { secondMayAnswerFirst: true }
      );

      expect(outcome(login)).toBe(AuthErrorCodes.INVALID_CREDENTIALS);
      expect(await sessionCount()).toBe(0);
    });
  });
});

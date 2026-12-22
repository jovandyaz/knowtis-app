import { LoginUserHandler, LogoutUserHandler } from '@jovandyaz/auth-nestjs';
import { AuthEventName } from '@jovandyaz/auth/server';
import { AuthEmailService } from '@jovandyaz/email-nestjs';
import { BadRequestException, Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { hash } from 'bcryptjs';
import { eq, inArray, sql } from 'drizzle-orm';
import { ok } from 'neverthrow';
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
import { createValidationPipe } from '../../../config/validation-pipe';
import { GlobalExceptionFilter } from '../../../core/filters/http-exception.filter';
import {
  DATABASE_CONNECTION,
  DatabaseModule,
  notes,
  sessions,
  users,
  type Database,
} from '../../../database';
import { DB_AVAILABLE } from '../../../test-support/database';
import {
  applyHttpConventions,
  testI18nModule,
} from '../../../test-support/http-app';
import { AnonymousAuthService } from '../application/services/anonymous-auth.service';
import { AuthModule } from '../auth.module';
import { DrizzleAnonymousDataMigrationRepository } from '../infrastructure/persistence/drizzle-anonymous-data-migration.repository';

const REGISTERED_ID = '00000000-0000-4000-8000-000000000651';
const REGISTERED_EMAIL = `e-${REGISTERED_ID}@test.local`;
const NEW_EMAIL = 'e-guest-migration-new@test.local';
const PASSWORD = 'Passw0rd!';
const CREDENTIALS = { email: REGISTERED_EMAIL, password: PASSWORD };
const DAY_MS = 24 * 60 * 60 * 1000;
const NATIVE_HEADERS = {
  origin: 'capacitor://localhost',
  'knowtis-client': 'ios',
};
const CLIENTS = [
  { client: 'the web', headers: {} },
  { client: 'the iOS app', headers: NATIVE_HEADERS },
];

interface Guest {
  id: string;
  noteId: string;
  proof: { anonymousUserId: string; anonymousToken: string };
}

@Global()
@Module({
  providers: [
    {
      provide: AuthEmailService,
      useValue: { sendEmailVerification: () => Promise.resolve(ok(undefined)) },
    },
  ],
  exports: [AuthEmailService],
})
class StubEmailModule {}

describe.runIf(DB_AVAILABLE)('auth session routes (database)', () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let db: Database;
  let guest: Guest;

  const post = (
    route: string,
    body: object,
    headers: Record<string, string> = {}
  ) =>
    fetch(`${baseUrl}/api/v1/auth/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  const logIn = (headers: Record<string, string> = {}, proof = guest.proof) =>
    post(
      'login',
      { email: REGISTERED_EMAIL, password: PASSWORD, ...proof },
      headers
    );

  const createGuest = async (): Promise<Guest> => {
    const response = await post('anonymous', {});
    const { user, accessToken } = (await response.json()) as {
      user: { id: string };
      accessToken: string;
    };
    const [note] = await db
      .insert(notes)
      .values({ ownerId: user.id, title: 'guest note', content: 'body' })
      .returning({ id: notes.id });
    return {
      id: user.id,
      noteId: note.id,
      proof: { anonymousUserId: user.id, anonymousToken: accessToken },
    };
  };

  const sessionCountOf = async (userId: string) =>
    (
      await db
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.userId, userId))
    ).length;

  const noteOwner = async () => {
    const [note] = await db
      .select({ ownerId: notes.ownerId })
      .from(notes)
      .where(eq(notes.id, guest.noteId));
    return note?.ownerId;
  };

  const registeredUserId = async () => {
    const [user] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, NEW_EMAIL));
    return user?.id ?? '';
  };

  const expectNothingIssued = async (response: Response) => {
    expect(response.status).toBe(503);
    expect(response.headers.getSetCookie()).toEqual([]);
    const body = JSON.stringify(await response.json());
    expect(body).not.toContain('accessToken');
    expect(body).not.toContain('refreshToken');
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          validate: validateEnv,
          envFilePath: ['.env.local', '.env'],
        }),
        DatabaseModule,
        EventEmitterModule.forRoot(),
        testI18nModule(),
        StubEmailModule,
        AuthModule,
      ],
    }).compile();
    db = moduleRef.get<Database>(DATABASE_CONNECTION);

    app = moduleRef.createNestApplication<NestExpressApplication>();
    app.useLogger(false);
    applyHttpConventions(app);
    app.useGlobalFilters(new GlobalExceptionFilter());
    app.useGlobalPipes(createValidationPipe());
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  beforeEach(async () => {
    await db.insert(users).values({
      id: REGISTERED_ID,
      email: REGISTERED_EMAIL,
      name: 'Registered',
      passwordHash: await hash(PASSWORD, 4),
    });
    guest = await createGuest();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await db.delete(users).where(inArray(users.id, [REGISTERED_ID, guest.id]));
    await db.delete(users).where(eq(users.email, NEW_EMAIL));
  });

  afterAll(async () => {
    await app.close();
  });

  const failMoveOnce = (error: Error) =>
    vi
      .spyOn(
        app.get(DrizzleAnonymousDataMigrationRepository),
        'migrateAnonymousData'
      )
      .mockRejectedValueOnce(error);

  describe.each(CLIENTS)('on $client', ({ headers }) => {
    it('refuses the login when the notes could not be moved, and moves them on the retry', async () => {
      failMoveOnce(new Error('connection lost'));

      await expectNothingIssued(await logIn(headers));
      expect(await sessionCountOf(REGISTERED_ID)).toBe(0);
      expect(await sessionCountOf(guest.id)).toBe(1);
      expect(await noteOwner()).toBe(guest.id);

      const retry = await logIn(headers);
      expect(retry.status).toBe(200);
      expect(await noteOwner()).toBe(REGISTERED_ID);
      expect(await sessionCountOf(REGISTERED_ID)).toBe(1);
    });

    it('refuses the registration when the notes could not be moved, and moves them on the login that follows', async () => {
      failMoveOnce(new Error('connection lost'));
      const emit = vi.spyOn(app.get(EventEmitter2), 'emit');

      await expectNothingIssued(
        await post(
          'register',
          {
            email: NEW_EMAIL,
            password: PASSWORD,
            name: 'New',
            ...guest.proof,
          },
          headers
        )
      );
      const newUserId = await registeredUserId();
      expect(newUserId).not.toBe('');
      expect(await sessionCountOf(newUserId)).toBe(0);
      expect(emit.mock.calls.map(([name]) => name)).toEqual([
        AuthEventName.REGISTER,
      ]);
      expect(await noteOwner()).toBe(guest.id);

      const login = await post(
        'login',
        { email: NEW_EMAIL, password: PASSWORD, ...guest.proof },
        headers
      );
      expect(login.status).toBe(200);
      expect(await noteOwner()).toBe(newUserId);
    });
  });

  it('refuses the login when the proof could not be checked', async () => {
    vi.spyOn(
      app.get(AnonymousAuthService),
      'verifyMigrationProof'
    ).mockRejectedValueOnce(new Error('connection lost'));

    await expectNothingIssued(await logIn());
    expect(await sessionCountOf(REGISTERED_ID)).toBe(0);
  });

  it('answers 503 even when the session of the new account cannot be revoked', async () => {
    failMoveOnce(new Error('connection lost'));
    vi.spyOn(app.get(LogoutUserHandler), 'discard').mockRejectedValueOnce(
      new Error('connection lost')
    );

    await expectNothingIssued(
      await post('register', {
        email: NEW_EMAIL,
        password: PASSWORD,
        name: 'New',
        ...guest.proof,
      })
    );
  });

  it('logs in without moving anything when the proof is refused', async () => {
    const response = await logIn(
      {},
      { anonymousUserId: guest.id, anonymousToken: 'not-a-token' }
    );

    expect(response.status).toBe(200);
    expect(await sessionCountOf(REGISTERED_ID)).toBe(1);
    expect(await noteOwner()).toBe(guest.id);
  });

  const afterProofCheck = (change: () => Promise<unknown>) => {
    const service = app.get(AnonymousAuthService);
    const verify = service.verifyMigrationProof.bind(service);
    vi.spyOn(service, 'verifyMigrationProof').mockImplementationOnce(
      async (token, userId) => {
        const verified = await verify(token, userId);
        await change();
        return verified;
      }
    );
  };

  it('puts the public profile alone on the request and in the answer', async () => {
    const login = vi.spyOn(app.get(LoginUserHandler), 'login');
    const profile = {
      id: REGISTERED_ID,
      email: REGISTERED_EMAIL,
      name: 'Registered',
      avatarUrl: null,
    };

    const response = await logIn();

    expect(login.mock.calls.map(([user]) => user)).toStrictEqual([profile]);
    expect((await response.json()) as unknown).toStrictEqual({
      user: profile,
      tokens: { accessToken: expect.any(String) },
    });
  });

  it('refuses the login when the password changed after it was checked', async () => {
    afterProofCheck(async () =>
      db
        .update(users)
        .set({ passwordHash: await hash('An0therPass!', 4) })
        .where(eq(users.id, REGISTERED_ID))
    );

    const response = await logIn();

    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await sessionCountOf(REGISTERED_ID)).toBe(0);
  });

  it('logs in when the guest stopped being one after its proof was checked', async () => {
    afterProofCheck(async () =>
      db.update(users).set({ isAnonymous: false }).where(eq(users.id, guest.id))
    );

    expect((await logIn()).status).toBe(200);
    expect(await sessionCountOf(REGISTERED_ID)).toBe(1);
    expect(await noteOwner()).toBe(guest.id);
  });

  it('refuses the login when the move fails with an HTTP exception', async () => {
    failMoveOnce(
      new BadRequestException('Source user is not an anonymous user')
    );

    await expectNothingIssued(await logIn());
    expect(await sessionCountOf(REGISTERED_ID)).toBe(0);
  });

  const ridCookieOf = (response: Response) =>
    response.headers
      .getSetCookie()
      .map((cookie) => /^rid=([^;]+)/.exec(cookie)?.[1])
      .find((value) => value !== undefined);

  it('clears the cookies of a web logout whose token expired, and keeps its live successor', async () => {
    const loggedInAt = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: loggedInAt });
    const expired = ridCookieOf(await post('login', CREDENTIALS));
    vi.setSystemTime(loggedInAt + 6 * DAY_MS);
    const successor = ridCookieOf(
      await post('refresh', {}, { cookie: `rid=${expired}` })
    );
    vi.setSystemTime(loggedInAt + 8 * DAY_MS);

    const logout = await post('logout', {}, { cookie: `rid=${expired}` });

    expect(logout.status).toBe(204);
    expect(logout.headers.getSetCookie()).toEqual([
      expect.stringMatching(/^rid=;/),
    ]);
    const refresh = await post('refresh', {}, { cookie: `rid=${successor}` });
    expect(refresh.status).toBe(200);
  });

  describe('a rotated token that comes back over the other transport', () => {
    const passGraceWindow = () =>
      db
        .update(sessions)
        .set({ rotatedAt: sql`${sessions.rotatedAt} - interval '31 seconds'` })
        .where(eq(sessions.userId, REGISTERED_ID));

    it('recovers a native token sent in the web cookie', async () => {
      const login = await post('login', CREDENTIALS, NATIVE_HEADERS);
      const { tokens } = (await login.json()) as {
        tokens: { refreshToken: string };
      };
      await post(
        'refresh',
        { refreshToken: tokens.refreshToken },
        NATIVE_HEADERS
      );
      await passGraceWindow();

      const response = await post(
        'refresh',
        {},
        { cookie: `rid=${tokens.refreshToken}` }
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        accessToken: expect.any(String),
      });
      expect(ridCookieOf(response)).toEqual(expect.any(String));
      expect(await sessionCountOf(REGISTERED_ID)).toBe(2);
    });

    it('revokes the family of a web token sent in a native body', async () => {
      const webToken = ridCookieOf(await post('login', CREDENTIALS));
      await post('refresh', {}, { cookie: `rid=${webToken}` });
      await passGraceWindow();

      const response = await post(
        'refresh',
        { refreshToken: webToken },
        NATIVE_HEADERS
      );

      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({
        code: 'TOKEN_REUSE_DETECTED',
      });
      expect(await sessionCountOf(REGISTERED_ID)).toBe(0);
    });
  });
});

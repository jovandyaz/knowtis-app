import { join } from 'node:path';

import { PASSWORD_HASHER, type PasswordHasher } from '@jovandyaz/auth-nestjs';
import { AuthEmailService } from '@jovandyaz/email-nestjs';
import { Global, Module, VersioningType } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { eq, inArray } from 'drizzle-orm';
import {
  AcceptLanguageResolver,
  I18nModule,
  I18nValidationExceptionFilter,
} from 'nestjs-i18n';
import { ok } from 'neverthrow';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  buildAllowedOrigins,
  buildCorsOptions,
} from '../../../config/cors-origins';
import { validateEnv } from '../../../config/env.config';
import { createValidationPipe } from '../../../config/validation-pipe';
import { GlobalExceptionFilter } from '../../../core/filters/http-exception.filter';
import {
  DATABASE_CONNECTION,
  DatabaseModule,
  type Database,
} from '../../../database/database.module';
import { users } from '../../../database/schema/users.schema';
import { DB_AVAILABLE } from '../../../test-support/database';
import { applyBodyParsersExcludingOauth } from '../../oauth/oidc-mount.middleware';
import { applyCspReportBodyParser } from '../../security/csp-report-body-parser';
import { AuthModule } from '../auth.module';

const ATTACKER_ID = '00000000-0000-4000-8000-000000000751';
const ATTACKER_EMAIL = `e-${ATTACKER_ID}@test.local`;
const REGISTERED_EMAIL = `registered-${ATTACKER_ID}@test.local`;
const PASSWORD = 'Attacker-Passw0rd!';
const FRONTEND_ORIGIN = 'https://knowtis.app';
const SIBLING_ORIGIN = 'https://sibling.knowtis.app';
const ATTACKER_ORIGIN = 'https://evil.example';

const CREDENTIALS = { email: ATTACKER_EMAIL, password: PASSWORD };
const REFRESH_COOKIE =
  /^rid=([^;]+); Max-Age=604800; Path=\/api\/v1\/auth; Expires=[^;]+; HttpOnly; SameSite=Lax$/;
const CLEARED_REFRESH_COOKIE =
  /^rid=; Path=\/api\/v1\/auth; Expires=Thu, 01 Jan 1970/;

type Fields = Record<string, string>;

function multipart(fields: Fields): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    form.append(name, value);
  }
  return form;
}

// fetch derives from each body the Content-Type its form enctype would send.
const FORM_BODIES = {
  'application/x-www-form-urlencoded': (fields: Fields) =>
    new URLSearchParams(fields),
  'multipart/form-data': multipart,
  'text/plain': (fields: Fields) => JSON.stringify(fields),
} as const;
const FORM_ENCTYPES = Object.keys(FORM_BODIES) as (keyof typeof FORM_BODIES)[];
const SESSION_ROUTES = [
  'login',
  'register',
  'refresh',
  'logout',
  'anonymous',
] as const;
type SessionRoute = (typeof SESSION_ROUTES)[number];

const stubEmailService = {
  sendEmailVerification: async () => ok(undefined),
  sendPasswordReset: async () => ok(undefined),
};

@Global()
@Module({
  providers: [{ provide: AuthEmailService, useValue: stubEmailService }],
  exports: [AuthEmailService],
})
class StubEmailModule {}

describe.runIf(DB_AVAILABLE)('auth session routes over HTTP (database)', () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let db: Database;
  let crossSiteFields: Record<SessionRoute, Fields>;

  const post = (
    route: SessionRoute,
    headers: Record<string, string>,
    body?: RequestInit['body']
  ) =>
    fetch(`${baseUrl}/api/v1/auth/${route}`, {
      method: 'POST',
      headers,
      ...(body !== undefined && { body }),
    });

  const postJson = (
    route: SessionRoute,
    fields: Fields,
    contentType = 'application/json'
  ) =>
    post(
      route,
      { 'content-type': contentType, origin: FRONTEND_ORIGIN },
      JSON.stringify(fields)
    );

  const setCookies = (response: Response) => response.headers.getSetCookie();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          skipProcessEnv: true,
          load: [
            () =>
              validateEnv({
                NODE_ENV: 'test',
                DATABASE_URL: process.env['DATABASE_URL'],
                FRONTEND_URL: FRONTEND_ORIGIN,
                JWT_SECRET: 'a'.repeat(40),
                JWT_REFRESH_SECRET: 'b'.repeat(40),
                TOKEN_HASH_KEY: Buffer.alloc(32, 7).toString('base64'),
              }),
          ],
        }),
        EventEmitterModule.forRoot(),
        I18nModule.forRoot({
          fallbackLanguage: 'en',
          loaderOptions: {
            path: join(__dirname, '../../../i18n/'),
            watch: false,
          },
          resolvers: [AcceptLanguageResolver],
        }),
        DatabaseModule,
        StubEmailModule,
        AuthModule,
      ],
    }).compile();

    app = moduleRef.createNestApplication<NestExpressApplication>({
      bodyParser: false,
      logger: false,
    });
    applyBodyParsersExcludingOauth(app);
    applyCspReportBodyParser(app);
    app.setGlobalPrefix('api');
    app.enableVersioning({
      type: VersioningType.URI,
      defaultVersion: '1',
      prefix: 'v',
    });
    app.use(cookieParser());
    app.enableCors(
      buildCorsOptions(buildAllowedOrigins('production', FRONTEND_ORIGIN))
    );
    app.useGlobalFilters(
      new GlobalExceptionFilter(),
      new I18nValidationExceptionFilter({ detailedErrors: false })
    );
    app.useGlobalPipes(createValidationPipe());
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();

    db = moduleRef.get<Database>(DATABASE_CONNECTION);
    const passwordHash = await moduleRef
      .get<PasswordHasher>(PASSWORD_HASHER, { strict: false })
      .hash(PASSWORD);
    await db.insert(users).values({
      id: ATTACKER_ID,
      email: ATTACKER_EMAIL,
      name: 'Attacker',
      passwordHash: passwordHash._unsafeUnwrap(),
      isAnonymous: false,
    });

    const [loginCookie] = setCookies(await postJson('login', CREDENTIALS));
    const [, refreshToken] = REFRESH_COOKIE.exec(loginCookie ?? '') ?? [];
    crossSiteFields = {
      login: CREDENTIALS,
      register: { ...CREDENTIALS, email: REGISTERED_EMAIL, name: 'Registered' },
      refresh: { refreshToken: refreshToken ?? '' },
      logout: {},
      anonymous: {},
    };
  }, 30_000);

  afterAll(async () => {
    await db
      .delete(users)
      .where(inArray(users.email, [ATTACKER_EMAIL, REGISTERED_EMAIL]));
    await app.close();
  });

  it('logs in and refreshes with JSON, setting the refresh cookie', async () => {
    const login = await postJson('login', CREDENTIALS);
    const refresh = await postJson('refresh', crossSiteFields.refresh);

    expect([login.status, refresh.status]).toEqual([200, 200]);
    expect(setCookies(login)).toEqual([expect.stringMatching(REFRESH_COOKIE)]);
    expect(setCookies(refresh)).toEqual([
      expect.stringMatching(REFRESH_COOKIE),
    ]);
  });

  describe.each([
    ['no body', undefined],
    ['an empty object', '{}'],
  ])('JSON declared with %s', (_label, body) => {
    const headers = {
      'content-type': 'application/json',
      origin: FRONTEND_ORIGIN,
    };

    it('mints an anonymous session', async () => {
      const response = await post('anonymous', headers, body);
      const { user } = (await response.json()) as { user: { id: string } };
      await db.delete(users).where(eq(users.id, user.id));

      expect(response.status).toBe(201);
      expect(setCookies(response)).toEqual([
        expect.stringMatching(REFRESH_COOKIE),
      ]);
    });

    it('refreshes from the cookie alone', async () => {
      const { refreshToken } = crossSiteFields.refresh;

      const response = await post(
        'refresh',
        { ...headers, cookie: `rid=${refreshToken}` },
        body
      );

      expect(response.status).toBe(200);
      expect(setCookies(response)).toEqual([
        expect.stringMatching(REFRESH_COOKIE),
      ]);
    });
  });

  it.each(['application/json; charset=utf-8', 'Application/JSON'])(
    'logs out with a body declared as %s',
    async (contentType) => {
      const response = await postJson('logout', {}, contentType);

      expect(response.status).toBe(204);
      expect(setCookies(response)).toEqual([
        expect.stringMatching(CLEARED_REFRESH_COOKIE),
      ]);
    }
  );

  it.each(SESSION_ROUTES)(
    'refuses a bodyless post without a content type to /auth/%s',
    async (route) => {
      const response = await post(route, { origin: SIBLING_ORIGIN });

      expect(setCookies(response)).toEqual([]);
      expect(response.status).toBe(415);
    }
  );

  it.each([
    [FRONTEND_ORIGIN, FRONTEND_ORIGIN],
    [SIBLING_ORIGIN, null],
    [ATTACKER_ORIGIN, null],
  ])(
    'answers the JSON preflight from %s by allowing origin %s',
    async (origin, allowed) => {
      const response = await fetch(`${baseUrl}/api/v1/auth/logout`, {
        method: 'OPTIONS',
        headers: {
          origin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type',
        },
      });

      expect(response.headers.get('access-control-allow-origin')).toBe(allowed);
    }
  );

  describe.each(FORM_ENCTYPES)('a cross-site %s form', (enctype) => {
    it.each(SESSION_ROUTES)(
      'is refused by /auth/%s without touching the refresh cookie',
      async (route) => {
        const response = await post(
          route,
          { origin: ATTACKER_ORIGIN },
          FORM_BODIES[enctype](crossSiteFields[route])
        );

        expect(setCookies(response)).toEqual([]);
        expect(response.status).toBe(415);
        expect(await response.json()).toEqual({
          statusCode: 415,
          message: expect.any(String),
          error: 'Unsupported Media Type',
          timestamp: expect.any(String),
          path: `/api/v1/auth/${route}`,
        });
      }
    );
  });
});

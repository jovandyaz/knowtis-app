import { join } from 'node:path';

import { PASSWORD_HASHER, type PasswordHasher } from '@jovandyaz/auth-nestjs';
import { AuthEmailService } from '@jovandyaz/email-nestjs';
import { Global, Module, VersioningType } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { inArray } from 'drizzle-orm';
import {
  AcceptLanguageResolver,
  I18nModule,
  I18nValidationExceptionFilter,
} from 'nestjs-i18n';
import { ok } from 'neverthrow';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildCorsOptions } from '../../../config/cors-origins';
import { validateEnv } from '../../../config/env.config';
import { createValidationPipe } from '../../../config/validation-pipe';
import { GlobalExceptionFilter } from '../../../core/filters/http-exception.filter';
import {
  DATABASE_CONNECTION,
  DatabaseModule,
  users,
  type Database,
} from '../../../database';
import { DB_AVAILABLE } from '../../../test-support/database';
import { applyBodyParsersExcludingOauth } from '../../oauth/oidc-mount.middleware';
import { applyCspReportBodyParser } from '../../security/csp-report-body-parser';
import { AuthModule } from '../auth.module';

const ATTACKER_ID = '00000000-0000-4000-8000-000000000751';
const ATTACKER_EMAIL = `e-${ATTACKER_ID}@test.local`;
const REGISTERED_EMAIL = `registered-${ATTACKER_ID}@test.local`;
const PASSWORD = 'Attacker-Passw0rd!';
const FRONTEND_ORIGIN = 'https://knowtis.app';
const ATTACKER_ORIGIN = 'https://evil.example';

const URLENCODED = 'application/x-www-form-urlencoded';
const UNREAD_BODY_STATUS = { login: 401, register: 400, refresh: 400 };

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

  const post = (
    route: string,
    contentType: string,
    body: string,
    origin: string
  ) =>
    fetch(`${baseUrl}/api/v1/auth/${route}`, {
      method: 'POST',
      headers: { 'content-type': contentType, origin },
      body,
    });

  const postJson = (route: string, fields: Record<string, string>) =>
    post(route, 'application/json', JSON.stringify(fields), FRONTEND_ORIGIN);

  const postCrossSiteForm = (route: string, fields: Record<string, string>) =>
    post(
      route,
      URLENCODED,
      new URLSearchParams(fields).toString(),
      ATTACKER_ORIGIN
    );

  const refreshTokenSetBy = (response: Response): string => {
    const [, token] =
      /^rid=([^;]+);/.exec(response.headers.getSetCookie().join('\n')) ?? [];
    if (!token) {
      throw new Error('The response set no refresh cookie');
    }
    return decodeURIComponent(token);
  };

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
    app.enableCors(buildCorsOptions([FRONTEND_ORIGIN]));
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
  }, 30_000);

  afterAll(async () => {
    await db
      .delete(users)
      .where(inArray(users.email, [ATTACKER_EMAIL, REGISTERED_EMAIL]));
    await app.close();
  });

  it('logs in from the frontend with JSON, setting the refresh cookie', async () => {
    const response = await postJson('login', {
      email: ATTACKER_EMAIL,
      password: PASSWORD,
    });

    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([
      expect.stringMatching(
        /^rid=[^;]+; Max-Age=604800; Path=\/api\/v1\/auth; Expires=[^;]+; HttpOnly; SameSite=Lax$/
      ),
    ]);
  });

  it.each(['login', 'register', 'refresh'] as const)(
    'refuses a cross-site form post to /auth/%s without setting a cookie',
    async (route) => {
      const credentials = { email: ATTACKER_EMAIL, password: PASSWORD };
      const fields = {
        login: credentials,
        register: {
          email: REGISTERED_EMAIL,
          password: PASSWORD,
          name: 'Registered',
        },
        refresh: {
          refreshToken: refreshTokenSetBy(await postJson('login', credentials)),
        },
      };

      const response = await postCrossSiteForm(route, fields[route]);

      expect(response.headers.getSetCookie()).toEqual([]);
      expect(response.status).toBe(UNREAD_BODY_STATUS[route]);
    }
  );
});

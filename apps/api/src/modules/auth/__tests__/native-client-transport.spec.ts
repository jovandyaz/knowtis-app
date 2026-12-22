import { join } from 'node:path';

import {
  LoginUserHandler,
  LogoutUserHandler,
  RefreshTokensHandler,
  RegisterUserHandler,
  TOKEN_SERVICE,
} from '@jovandyaz/auth-nestjs';
import { AuthErrors } from '@jovandyaz/auth/server';
import { AuthEmailService } from '@jovandyaz/email-nestjs';
import {
  Global,
  InternalServerErrorException,
  Module,
  VersioningType,
} from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import {
  AcceptLanguageResolver,
  I18nModule,
  I18nValidationExceptionFilter,
} from 'nestjs-i18n';
import { err, ok } from 'neverthrow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildAllowedOrigins,
  buildCorsOptions,
} from '../../../config/cors-origins';
import { createValidationPipe } from '../../../config/validation-pipe';
import { GlobalExceptionFilter } from '../../../core/filters/http-exception.filter';
import { DATABASE_CONNECTION } from '../../../database';
import { infrastructureStub } from '../../../test-support/module-boot';
import { AnonymousAuthService } from '../application/services/anonymous-auth.service';
import { AuthModule } from '../auth.module';
import { DrizzleAnonymousDataMigrationRepository } from '../infrastructure/persistence/drizzle-anonymous-data-migration.repository';

const AUTH_PATH = '/api/v1/auth';
// Spelled out rather than imported: values read from the code under test
// would keep passing wherever that code drifted to.
const IOS_ORIGIN = 'capacitor://localhost';
const CLIENT_HEADER = 'knowtis-client';
const WEB_ORIGIN = 'https://knowtis.app';
const USER_AGENT = 'native-transport-spec';
const STORED_REFRESH = 'stored-refresh';
const COOKIE_REFRESH = 'cookie-refresh';
const USER = { id: 'user-1', email: 'user@knowtis.app', name: 'User' };
const ISSUED = { accessToken: 'issued-access', refreshToken: 'issued-refresh' };
const ROTATED = {
  accessToken: 'rotated-access',
  refreshToken: 'rotated-refresh',
};
const CREDENTIALS = { email: USER.email, password: 'Passw0rd!' };
const TOKEN_REJECTED = err({
  code: 'INVALID_REFRESH_TOKEN',
  message: 'Invalid refresh token',
});
const SESSION_FAILED = err({
  code: 'INTERNAL_ERROR',
  message: 'Failed to persist session',
});
const REGISTRATION = { ...CREDENTIALS, name: USER.name };

const NATIVE_HEADERS = { origin: IOS_ORIGIN, [CLIENT_HEADER]: 'ios' };
const WEB_HEADERS = { origin: WEB_ORIGIN };
const WEB_CALLERS = [
  { caller: 'a web origin', headers: WEB_HEADERS },
  {
    caller: 'a web origin sending the native header',
    headers: { ...WEB_HEADERS, [CLIENT_HEADER]: 'ios' },
  },
  {
    caller: 'the iOS origin without the header',
    headers: { origin: IOS_ORIGIN },
  },
  {
    caller: 'the iOS origin with the X-prefixed header',
    headers: { origin: IOS_ORIGIN, 'x-knowtis-client': 'ios' },
  },
  {
    caller: 'the Android WebView origin with the android header',
    headers: { origin: 'https://localhost', [CLIENT_HEADER]: 'android' },
  },
];

const CALLERS = [
  { caller: 'the iOS app', headers: NATIVE_HEADERS },
  ...WEB_CALLERS,
];

const CONFIG: Readonly<Record<string, string>> = {
  NODE_ENV: 'production',
  FRONTEND_URL: WEB_ORIGIN,
  JWT_SECRET: 'a'.repeat(48),
  JWT_REFRESH_SECRET: 'b'.repeat(48),
  TOKEN_HASH_KEY: 'PQV5tRVJdT2jlfeIfLDEUYt4RREaWnkTZuwZ1qGf5pI=',
};

@Global()
@Module({
  providers: [
    { provide: DATABASE_CONNECTION, useFactory: infrastructureStub },
    { provide: AuthEmailService, useFactory: infrastructureStub },
  ],
  exports: [DATABASE_CONNECTION, AuthEmailService],
})
class StubInfrastructureModule {}

describe('auth session transport for native clients', () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let loginHandler: {
    login: ReturnType<typeof vi.fn>;
    validateCredentials: ReturnType<typeof vi.fn>;
  };
  let registerHandler: { execute: ReturnType<typeof vi.fn> };
  let refreshHandler: { execute: ReturnType<typeof vi.fn> };
  let logoutHandler: { execute: ReturnType<typeof vi.fn> };
  let anonymousAuthService: {
    createAnonymousSession: ReturnType<typeof vi.fn>;
  };

  function post(
    route: string,
    body: object,
    headers: Record<string, string>
  ): Promise<Response> {
    return fetch(`${baseUrl}${AUTH_PATH}/${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': USER_AGENT,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }

  function ridCookiesSetTo(response: Response, value: string) {
    return response.headers
      .getSetCookie()
      .filter((cookie) => cookie.startsWith(`rid=${value};`));
  }

  beforeEach(async () => {
    const session = { user: USER, tokens: ISSUED };
    loginHandler = {
      login: vi.fn().mockResolvedValue(ok(session)),
      validateCredentials: vi.fn().mockResolvedValue(ok(USER)),
    };
    registerHandler = { execute: vi.fn().mockResolvedValue(ok(session)) };
    refreshHandler = { execute: vi.fn().mockResolvedValue(ok(ROTATED)) };
    logoutHandler = { execute: vi.fn().mockResolvedValue(ok(undefined)) };
    anonymousAuthService = {
      createAnonymousSession: vi
        .fn()
        .mockResolvedValue({ user: USER, ...ISSUED }),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          skipProcessEnv: true,
          load: [() => CONFIG],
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
        StubInfrastructureModule,
        AuthModule,
      ],
    })
      .overrideProvider(TOKEN_SERVICE)
      .useFactory({ factory: infrastructureStub })
      .overrideProvider(LoginUserHandler)
      .useValue(loginHandler)
      .overrideProvider(RegisterUserHandler)
      .useValue(registerHandler)
      .overrideProvider(RefreshTokensHandler)
      .useValue(refreshHandler)
      .overrideProvider(LogoutUserHandler)
      .useValue(logoutHandler)
      .overrideProvider(AnonymousAuthService)
      .useValue(anonymousAuthService)
      .overrideProvider(DrizzleAnonymousDataMigrationRepository)
      .useValue({})
      .compile();

    app = moduleRef.createNestApplication<NestExpressApplication>();
    app.useLogger(false);
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    app.enableVersioning({
      type: VersioningType.URI,
      defaultVersion: '1',
      prefix: 'v',
    });
    app.enableCors(
      buildCorsOptions(buildAllowedOrigins('production', WEB_ORIGIN))
    );
    app.useGlobalFilters(
      new GlobalExceptionFilter(),
      new I18nValidationExceptionFilter({ detailedErrors: false })
    );
    app.useGlobalPipes(createValidationPipe());
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  afterEach(async () => {
    await app.close();
  });

  describe('login', () => {
    it('returns the refresh token in the body and sets no cookie', async () => {
      const response = await post('login', CREDENTIALS, NATIVE_HEADERS);

      expect(response.status).toBe(200);
      expect(await response.json()).toStrictEqual({
        user: USER,
        tokens: ISSUED,
      });
      expect(response.headers.getSetCookie()).toStrictEqual([]);
      expect(response.headers.get('cache-control')).toBe('no-store');
    });

    it('opens a native session', async () => {
      await post('login', CREDENTIALS, NATIVE_HEADERS);

      expect(loginHandler.login.mock.calls[0]?.[1]).toStrictEqual({
        userAgent: USER_AGENT,
        ipAddress: expect.any(String),
        client: 'native',
      });
    });

    it.each(WEB_CALLERS)(
      'keeps the refresh token in the cookie for $caller',
      async ({ headers }) => {
        const response = await post('login', CREDENTIALS, headers);

        expect(response.status).toBe(200);
        expect(await response.json()).toStrictEqual({
          user: USER,
          tokens: { accessToken: ISSUED.accessToken },
        });
        expect(ridCookiesSetTo(response, ISSUED.refreshToken)).toHaveLength(1);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(loginHandler.login.mock.calls[0]?.[1]).toStrictEqual({
          userAgent: USER_AGENT,
          ipAddress: expect.any(String),
        });
      }
    );

    it.each(CALLERS)(
      'keeps a failed login out of caches for $caller',
      async ({ headers }) => {
        loginHandler.login.mockResolvedValue(SESSION_FAILED);

        const response = await post('login', CREDENTIALS, headers);

        expect(response.status).toBe(500);
        expect(response.headers.get('cache-control')).toBe('no-store');
      }
    );
  });

  describe('register', () => {
    it('returns the refresh token in the body of a native session', async () => {
      const response = await post('register', REGISTRATION, NATIVE_HEADERS);

      expect(response.status).toBe(201);
      expect(await response.json()).toStrictEqual({
        user: USER,
        tokens: ISSUED,
      });
      expect(response.headers.getSetCookie()).toStrictEqual([]);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(registerHandler.execute.mock.calls[0]?.[1]).toStrictEqual({
        userAgent: USER_AGENT,
        ipAddress: expect.any(String),
        client: 'native',
      });
    });

    it.each(WEB_CALLERS)(
      'keeps the refresh token in the cookie for $caller',
      async ({ headers }) => {
        const response = await post('register', REGISTRATION, headers);

        expect(await response.json()).toStrictEqual({
          user: USER,
          tokens: { accessToken: ISSUED.accessToken },
        });
        expect(ridCookiesSetTo(response, ISSUED.refreshToken)).toHaveLength(1);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(registerHandler.execute.mock.calls[0]?.[1]).toStrictEqual({
          userAgent: USER_AGENT,
          ipAddress: expect.any(String),
        });
      }
    );

    it.each(CALLERS)(
      'keeps a failed registration out of caches for $caller',
      async ({ headers }) => {
        registerHandler.execute.mockResolvedValue(SESSION_FAILED);

        const response = await post('register', REGISTRATION, headers);

        expect(response.status).toBe(500);
        expect(response.headers.get('cache-control')).toBe('no-store');
      }
    );
  });

  describe('anonymous', () => {
    it('returns the refresh token in the body of a native session', async () => {
      const response = await post('anonymous', {}, NATIVE_HEADERS);

      expect(response.status).toBe(201);
      expect(await response.json()).toStrictEqual({ user: USER, ...ISSUED });
      expect(response.headers.getSetCookie()).toStrictEqual([]);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(
        anonymousAuthService.createAnonymousSession.mock.calls
      ).toStrictEqual([[undefined, { client: 'native' }]]);
    });

    it.each(WEB_CALLERS)(
      'keeps the refresh token in the cookie for $caller',
      async ({ headers }) => {
        const response = await post('anonymous', {}, headers);

        expect(await response.json()).toStrictEqual({
          user: USER,
          accessToken: ISSUED.accessToken,
        });
        expect(ridCookiesSetTo(response, ISSUED.refreshToken)).toHaveLength(1);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(
          anonymousAuthService.createAnonymousSession.mock.calls
        ).toStrictEqual([[undefined]]);
      }
    );

    it.each(CALLERS)(
      'keeps a failed anonymous session out of caches for $caller',
      async ({ headers }) => {
        anonymousAuthService.createAnonymousSession.mockRejectedValue(
          new InternalServerErrorException('Failed to create anonymous session')
        );

        const response = await post('anonymous', {}, headers);

        expect(response.status).toBe(500);
        expect(response.headers.get('cache-control')).toBe('no-store');
      }
    );
  });

  describe('refresh', () => {
    it('rotates the body token and returns the new refresh token', async () => {
      const response = await post(
        'refresh',
        { refreshToken: STORED_REFRESH },
        NATIVE_HEADERS
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toStrictEqual(ROTATED);
      expect(response.headers.getSetCookie()).toStrictEqual([]);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(refreshHandler.execute.mock.calls).toStrictEqual([
        [STORED_REFRESH],
      ]);
    });

    it('rotates the body token, not a rid cookie sent alongside it', async () => {
      await post(
        'refresh',
        { refreshToken: STORED_REFRESH },
        { ...NATIVE_HEADERS, cookie: `rid=${COOKIE_REFRESH}` }
      );

      expect(refreshHandler.execute.mock.calls).toStrictEqual([
        [STORED_REFRESH],
      ]);
    });

    it('ignores a rid cookie and refuses a body without a token', async () => {
      const response = await post(
        'refresh',
        {},
        { ...NATIVE_HEADERS, cookie: `rid=${COOKIE_REFRESH}` }
      );

      expect(response.status).toBe(400);
      expect(response.headers.getSetCookie()).toStrictEqual([]);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(refreshHandler.execute).not.toHaveBeenCalled();
    });

    it('keeps the refusal of a rejected body token out of caches', async () => {
      refreshHandler.execute.mockResolvedValue(TOKEN_REJECTED);

      const response = await post(
        'refresh',
        { refreshToken: STORED_REFRESH },
        NATIVE_HEADERS
      );

      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
    });

    it.each(WEB_CALLERS)(
      'keeps the refusal out of caches when $caller refreshes without a token',
      async ({ headers }) => {
        const response = await post('refresh', {}, headers);

        expect(response.status).toBe(400);
        expect(response.headers.get('cache-control')).toBe('no-store');
      }
    );

    it.each(WEB_CALLERS)(
      'keeps the refusal out of caches when $caller refreshes with a rejected token',
      async ({ headers }) => {
        refreshHandler.execute.mockResolvedValue(TOKEN_REJECTED);

        const response = await post(
          'refresh',
          {},
          { ...headers, cookie: `rid=${COOKIE_REFRESH}` }
        );

        expect(response.status).toBe(401);
        expect(response.headers.get('cache-control')).toBe('no-store');
      }
    );

    it('still rotates the rid cookie for a web origin sending the native header', async () => {
      const response = await post(
        'refresh',
        {},
        {
          ...WEB_HEADERS,
          [CLIENT_HEADER]: 'ios',
          cookie: `rid=${COOKIE_REFRESH}`,
        }
      );

      expect(await response.json()).toStrictEqual({
        accessToken: ROTATED.accessToken,
      });
      expect(ridCookiesSetTo(response, ROTATED.refreshToken)).toHaveLength(1);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(refreshHandler.execute.mock.calls).toStrictEqual([
        [COOKIE_REFRESH],
      ]);
    });
  });

  describe('logout', () => {
    it('deletes the session named by the body token and sets no cookie', async () => {
      const response = await post(
        'logout',
        { refreshToken: STORED_REFRESH },
        { ...NATIVE_HEADERS, cookie: `rid=${COOKIE_REFRESH}` }
      );

      expect(response.status).toBe(204);
      expect(response.headers.getSetCookie()).toStrictEqual([]);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(logoutHandler.execute.mock.calls).toStrictEqual([
        [STORED_REFRESH],
      ]);
    });

    it('keeps the refusal of a rejected body token out of caches', async () => {
      logoutHandler.execute.mockResolvedValue(TOKEN_REJECTED);

      const response = await post(
        'logout',
        { refreshToken: STORED_REFRESH },
        NATIVE_HEADERS
      );

      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
    });

    it.each(WEB_CALLERS)(
      'keeps a logout out of caches for $caller',
      async ({ headers }) => {
        const response = await post(
          'logout',
          {},
          {
            ...headers,
            cookie: `rid=${COOKIE_REFRESH}`,
          }
        );

        expect(response.status).toBe(204);
        expect(response.headers.get('cache-control')).toBe('no-store');
      }
    );

    it('answers a native logout without a token and revokes nothing', async () => {
      const response = await post(
        'logout',
        {},
        { ...NATIVE_HEADERS, cookie: `rid=${COOKIE_REFRESH}` }
      );

      expect(response.status).toBe(204);
      expect(response.headers.getSetCookie()).toStrictEqual([]);
      expect(logoutHandler.execute).not.toHaveBeenCalled();
    });

    it('keeps the web cookie when its logout is refused', async () => {
      logoutHandler.execute.mockResolvedValue(TOKEN_REJECTED);

      const response = await post(
        'logout',
        {},
        { ...WEB_HEADERS, cookie: `rid=${COOKIE_REFRESH}` }
      );

      expect(response.status).toBe(401);
      expect(response.headers.getSetCookie()).toStrictEqual([]);
      expect(response.headers.get('cache-control')).toBe('no-store');
    });

    it('still clears the rid cookie for a web origin sending the native header', async () => {
      const response = await post(
        'logout',
        {},
        {
          ...WEB_HEADERS,
          [CLIENT_HEADER]: 'ios',
          cookie: `rid=${COOKIE_REFRESH}`,
        }
      );

      expect(response.status).toBe(204);
      expect(ridCookiesSetTo(response, '').length).toBeGreaterThan(0);
      expect(logoutHandler.execute.mock.calls).toStrictEqual([
        [COOKIE_REFRESH],
      ]);
    });
  });

  describe.each([
    { caller: 'the iOS app', headers: NATIVE_HEADERS },
    { caller: 'a web origin', headers: WEB_HEADERS },
  ])('refusals of $caller that never reach a handler', ({ headers }) => {
    it('keeps bad credentials out of caches', async () => {
      loginHandler.validateCredentials.mockResolvedValue(
        err(AuthErrors.invalidCredentials())
      );

      const response = await post('login', CREDENTIALS, headers);

      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(loginHandler.login).not.toHaveBeenCalled();
    });

    it.each([
      { route: 'login', body: CREDENTIALS },
      { route: 'register', body: REGISTRATION },
      { route: 'anonymous', body: {} },
      { route: 'refresh', body: { refreshToken: STORED_REFRESH } },
      { route: 'logout', body: { refreshToken: STORED_REFRESH } },
    ])(
      'keeps a malformed $route body out of caches',
      async ({ route, body }) => {
        const response = await post(route, { ...body, unknown: true }, headers);

        expect(response.status).toBe(400);
        expect(response.headers.get('cache-control')).toBe('no-store');
      }
    );

    it('refuses a logout whose token is not a string', async () => {
      const response = await post('logout', { refreshToken: ['x'] }, headers);

      expect(response.status).toBe(400);
      expect(logoutHandler.execute).not.toHaveBeenCalled();
    });
  });

  it('lets the iOS app preflight a request carrying the native header', async () => {
    const response = await fetch(`${baseUrl}${AUTH_PATH}/refresh`, {
      method: 'OPTIONS',
      headers: {
        origin: IOS_ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': `content-type,${CLIENT_HEADER}`,
      },
    });

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe(
      IOS_ORIGIN
    );
    expect(
      (response.headers.get('access-control-allow-headers') ?? '')
        .toLowerCase()
        .split(',')
    ).toContain(CLIENT_HEADER);
  });
});

import { randomUUID } from 'node:crypto';

import { ConfigModule } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { eq, or, sql } from 'drizzle-orm';
import { exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  DATABASE_CONNECTION,
  DatabaseModule,
  type Database,
} from '../../../database/database.module';
import { oauthPayloads } from '../../../database/schema/oauth-payloads.schema';
import { DB_AVAILABLE } from '../../../test-support/database';
import { OAUTH_PROVIDER } from '../oauth.tokens';
import {
  applyBodyParsersExcludingOauth,
  createOidcMount,
} from '../oidc-mount.middleware';
import {
  createOidcProvider,
  type OidcProviderHandle,
} from '../oidc-provider.factory';

const REDIRECT_URI = 'https://client.example.com/callback';

describe.runIf(DB_AVAILABLE)('OAuth form endpoints behind the mount', () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let db: Database;
  let provider: OidcProviderHandle['provider'];
  let clientId: string;

  const postForm = (path: string, fields: Record<string, string>) =>
    fetch(`${baseUrl}/oauth/${path}`, {
      method: 'POST',
      body: new URLSearchParams(fields),
    });

  beforeAll(async () => {
    const { privateKey } = await generateKeyPair('ES256', {
      extractable: true,
    });
    const signingKey = {
      ...(await exportJWK(privateKey)),
      kid: 'form-endpoints',
      alg: 'ES256',
      use: 'sig',
    };
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [() => ({ DATABASE_URL: process.env['DATABASE_URL'] })],
        }),
        DatabaseModule,
      ],
      providers: [
        {
          provide: OAUTH_PROVIDER,
          inject: [DATABASE_CONNECTION],
          useFactory: (database: Database) =>
            createOidcProvider({
              db: database,
              issuer: 'https://auth.knowtis.test',
              jwks: { keys: [signingKey] },
              cookieKeys: ['form-endpoints-cookie-secret'],
              resourceUrl: 'https://mcp.knowtis.test/mcp',
              frontendUrl: 'https://app.knowtis.test',
            }),
        },
      ],
    }).compile();
    db = moduleRef.get<Database>(DATABASE_CONNECTION);
    ({ provider } = moduleRef.get<OidcProviderHandle>(OAUTH_PROVIDER));

    app = moduleRef.createNestApplication<NestExpressApplication>({
      bodyParser: false,
      logger: false,
    });
    app.use(createOidcMount(app));
    applyBodyParsersExcludingOauth(app);
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();

    const registration = await fetch(`${baseUrl}/oauth/reg`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [REDIRECT_URI] }),
    });
    ({ client_id: clientId } = (await registration.json()) as {
      client_id: string;
    });
  });

  afterAll(async () => {
    await db
      .delete(oauthPayloads)
      .where(
        or(
          eq(oauthPayloads.id, clientId),
          sql`${oauthPayloads.payload} ->> 'clientId' = ${clientId}`
        )
      );
    await app.close();
  });

  it.each([
    ['authorization_code', 'invalid_grant'],
    ['password', 'unsupported_grant_type'],
  ])(
    'answers a token request for the submitted grant type %s with %s',
    async (grantType, error) => {
      const response = await postForm('token', {
        client_id: clientId,
        grant_type: grantType,
        code: 'unknown-code',
        code_verifier: 'v'.repeat(43),
        redirect_uri: REDIRECT_URI,
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error });
    }
  );

  it('revokes the submitted refresh token', async () => {
    const client = await provider.Client.find(clientId);
    if (!client) {
      throw new Error('The registered client was not stored');
    }
    const accountId = randomUUID();
    const grantId = await new provider.Grant({ accountId, clientId }).save();
    const token = await new provider.RefreshToken({
      accountId,
      client,
      grantId,
      gty: 'authorization_code',
    } as ConstructorParameters<typeof provider.RefreshToken>[0]).save();
    expect(await provider.RefreshToken.find(token)).toBeDefined();

    const response = await postForm('token/revocation', {
      client_id: clientId,
      token,
    });

    expect(response.status).toBe(200);
    expect(await provider.RefreshToken.find(token)).toBeUndefined();
  });
});

import {
  JWT_AUDIENCE_ACCESS,
  JWT_AUDIENCE_REFRESH,
  JWT_ISSUER,
} from '@jovandyaz/auth-nestjs';
import { UserId } from '@jovandyaz/auth/server';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { JwtTokenService } from './jwt-token.service';

function createConfig(): ConfigService {
  const secrets: Record<string, string> = {
    JWT_SECRET: 'access-secret',
    JWT_REFRESH_SECRET: 'refresh-secret',
  };
  return {
    getOrThrow: (key: string) => secrets[key],
    get: (_key: string, fallback?: string) => fallback,
  } as unknown as ConfigService;
}

function createService(): JwtTokenService {
  return new JwtTokenService(new JwtService(), createConfig());
}

const ACCESS_SECRET = 'a'.repeat(48);
const REFRESH_SECRET = 'b'.repeat(48);

interface DecodedClaims {
  iss?: string;
  aud?: string;
  sub?: string;
  iat?: number;
  exp?: number;
  jti?: string;
  client?: string;
  familyIssuedAt?: number;
}

describe('JwtTokenService', () => {
  const userId = UserId.fromTrusted('11111111-1111-4111-8111-111111111111');

  it('round-trips the familyId claim through the refresh token', async () => {
    const service = createService();

    const generated = await service.generateTokens(userId, 'u@example.com', {
      familyId: 'fam-9',
    });
    expect(generated.isOk()).toBe(true);

    const verified = await service.verifyRefreshToken(
      generated._unsafeUnwrap().refreshToken
    );
    expect(verified.isOk()).toBe(true);
    expect(verified._unsafeUnwrap().familyId).toBe('fam-9');
  });

  it('omits familyId when none is provided', async () => {
    const service = createService();

    const generated = await service.generateTokens(userId, 'u@example.com');
    expect(generated.isOk()).toBe(true);

    const verified = await service.verifyRefreshToken(
      generated._unsafeUnwrap().refreshToken
    );
    expect(verified.isOk()).toBe(true);
    expect(verified._unsafeUnwrap().familyId).toBeUndefined();
  });

  describe('within a single second', () => {
    beforeEach(() => {
      vi.useFakeTimers({
        toFake: ['Date'],
        now: new Date('2026-09-27T12:00:00.000Z'),
      });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('signs a distinct refresh token on every call for the same user and family', async () => {
      const jwtService = new JwtService();
      const service = new JwtTokenService(jwtService, createConfig());

      const first = await service.generateTokens(userId, 'u@example.com', {
        familyId: 'fam-9',
      });
      const second = await service.generateTokens(userId, 'u@example.com', {
        familyId: 'fam-9',
      });

      const firstToken = first._unsafeUnwrap().refreshToken;
      const secondToken = second._unsafeUnwrap().refreshToken;
      expect(jwtService.decode<DecodedClaims>(firstToken).iat).toBe(
        jwtService.decode<DecodedClaims>(secondToken).iat
      );
      expect(firstToken).not.toBe(secondToken);
    });
  });

  describe('session lifetime claims', () => {
    const NOW_SECONDS = 1_797_768_000;
    const FAMILY_ISSUED_AT = 1_796_904_000;
    let jwtService: JwtService;
    let service: JwtTokenService;

    beforeEach(() => {
      vi.useFakeTimers({
        toFake: ['Date'],
        now: new Date('2026-12-20T12:00:00.000Z'),
      });
      jwtService = new JwtService({
        signOptions: { algorithm: 'HS256', expiresIn: '15m' },
      });
      service = new JwtTokenService(jwtService, createConfig());
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('round-trips the native client and family start through the refresh token', async () => {
      const generated = await service.generateTokens(userId, 'u@example.com', {
        familyId: 'fam-9',
        client: 'native',
        familyIssuedAt: FAMILY_ISSUED_AT,
        refreshExpiresAt: new Date('2027-01-19T12:00:00.000Z'),
      });
      expect(generated.isOk()).toBe(true);

      const verified = await service.verifyRefreshToken(
        generated._unsafeUnwrap().refreshToken
      );

      expect(verified._unsafeUnwrap()).toEqual({
        sub: userId.value,
        email: 'u@example.com',
        familyId: 'fam-9',
        client: 'native',
        familyIssuedAt: FAMILY_ISSUED_AT,
      });
    });

    it('expires a native refresh token at refreshExpiresAt, rounded up to the second, despite the module default expiresIn', async () => {
      const generated = await service.generateTokens(userId, 'u@example.com', {
        familyId: 'fam-9',
        client: 'native',
        familyIssuedAt: FAMILY_ISSUED_AT,
        refreshExpiresAt: new Date('2027-01-19T12:00:00.250Z'),
      });
      expect(generated.isOk()).toBe(true);
      const { accessToken, refreshToken } = generated._unsafeUnwrap();

      expect(jwtService.decode<DecodedClaims>(refreshToken)).toMatchObject({
        iat: NOW_SECONDS,
        exp: 1_800_360_001,
      });
      expect(jwtService.decode<DecodedClaims>(accessToken)).toMatchObject({
        client: 'native',
        familyIssuedAt: FAMILY_ISSUED_AT,
        exp: NOW_SECONDS + 15 * 60,
      });
    });

    it('keeps web tokens free of native claims and on JWT_REFRESH_EXPIRES_IN', async () => {
      const generated = await service.generateTokens(userId, 'u@example.com', {
        familyId: 'fam-9',
      });
      const { accessToken, refreshToken } = generated._unsafeUnwrap();

      for (const token of [accessToken, refreshToken]) {
        const claims = jwtService.decode<DecodedClaims>(token);
        expect(claims).not.toHaveProperty('client');
        expect(claims).not.toHaveProperty('familyIssuedAt');
      }
      expect(jwtService.decode<DecodedClaims>(refreshToken).exp).toBe(
        NOW_SECONDS + 7 * 24 * 60 * 60
      );
    });
  });

  it('rejects a refresh token signed with the wrong secret', async () => {
    const service = createService();
    const forged = await new JwtService().signAsync(
      { sub: userId.value, email: 'u@example.com', familyId: 'fam-9' },
      { secret: 'access-secret', expiresIn: '7d', algorithm: 'HS256' }
    );

    const verified = await service.verifyRefreshToken(forged);

    expect(verified.isErr()).toBe(true);
  });

  describe('issuer and audience claims', () => {
    let service: JwtTokenService;
    let jwtService: JwtService;

    beforeEach(() => {
      jwtService = new JwtService({});
      const configService = {
        getOrThrow: (key: string) =>
          key === 'JWT_SECRET' ? ACCESS_SECRET : REFRESH_SECRET,
        get: (_key: string, defaultValue?: unknown) => defaultValue,
      } as unknown as ConfigService;
      service = new JwtTokenService(jwtService, configService);
    });

    it('should sign access tokens with issuer and access audience', async () => {
      const result = await service.generateTokens(
        UserId.fromTrusted('11111111-1111-1111-1111-111111111111'),
        'user@example.com'
      );
      expect(result.isOk()).toBe(true);
      const decoded = jwtService.decode<DecodedClaims>(
        result._unsafeUnwrap().accessToken
      );
      expect(decoded.iss).toBe(JWT_ISSUER);
      expect(decoded.aud).toBe(JWT_AUDIENCE_ACCESS);
    });

    it('should sign refresh tokens with issuer and refresh audience', async () => {
      const result = await service.generateTokens(
        UserId.fromTrusted('11111111-1111-1111-1111-111111111111'),
        'user@example.com'
      );
      const decoded = jwtService.decode<DecodedClaims>(
        result._unsafeUnwrap().refreshToken
      );
      expect(decoded.iss).toBe(JWT_ISSUER);
      expect(decoded.aud).toBe(JWT_AUDIENCE_REFRESH);
    });

    it('should reject refresh tokens missing issuer/audience claims', async () => {
      const legacyToken = await jwtService.signAsync(
        {
          sub: '11111111-1111-1111-1111-111111111111',
          email: 'user@example.com',
        },
        { secret: REFRESH_SECRET, expiresIn: '7d', algorithm: 'HS256' }
      );
      const result = await service.verifyRefreshToken(legacyToken);
      expect(result.isErr()).toBe(true);
    });

    it('should accept refresh tokens carrying the expected claims', async () => {
      const generated = await service.generateTokens(
        UserId.fromTrusted('11111111-1111-1111-1111-111111111111'),
        'user@example.com'
      );
      const result = await service.verifyRefreshToken(
        generated._unsafeUnwrap().refreshToken
      );
      expect(result.isOk()).toBe(true);
    });

    it('should accept refresh tokens minted without a jti', async () => {
      const legacyToken = await jwtService.signAsync(
        {
          sub: '11111111-1111-1111-1111-111111111111',
          email: 'user@example.com',
        },
        {
          secret: REFRESH_SECRET,
          expiresIn: '7d',
          algorithm: 'HS256',
          issuer: JWT_ISSUER,
          audience: JWT_AUDIENCE_REFRESH,
        }
      );
      expect(jwtService.decode<DecodedClaims>(legacyToken).jti).toBeUndefined();

      const result = await service.verifyRefreshToken(legacyToken);

      expect(result.isOk()).toBe(true);
    });

    it('should reject refresh tokens with a wrong issuer', async () => {
      const tampered = await jwtService.signAsync(
        {
          sub: '11111111-1111-1111-1111-111111111111',
          email: 'user@example.com',
        },
        {
          secret: REFRESH_SECRET,
          expiresIn: '7d',
          algorithm: 'HS256',
          issuer: 'evil-api',
          audience: JWT_AUDIENCE_REFRESH,
        }
      );
      const result = await service.verifyRefreshToken(tampered);
      expect(result.isErr()).toBe(true);
    });

    it('should reject refresh tokens with a mismatched audience', async () => {
      const tampered = await jwtService.signAsync(
        {
          sub: '11111111-1111-1111-1111-111111111111',
          email: 'user@example.com',
        },
        {
          secret: REFRESH_SECRET,
          expiresIn: '7d',
          algorithm: 'HS256',
          issuer: JWT_ISSUER,
          audience: JWT_AUDIENCE_ACCESS,
        }
      );
      const result = await service.verifyRefreshToken(tampered);
      expect(result.isErr()).toBe(true);
    });
  });
});

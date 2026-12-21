import { randomUUID } from 'node:crypto';

import {
  JWT_AUDIENCE_ACCESS,
  JWT_AUDIENCE_REFRESH,
  JWT_ISSUER,
  type GenerateTokensOptions,
  type JwtPayload,
  type TokenService,
} from '@jovandyaz/auth-nestjs';
import { AuthErrors } from '@jovandyaz/auth/server';
import type {
  AuthDomainError,
  AuthTokens,
  UserId,
} from '@jovandyaz/auth/server';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService, type JwtSignOptions } from '@nestjs/jwt';
import { err, ok, type Result } from 'neverthrow';

const MS_PER_SECOND = 1000;

@Injectable()
export class JwtTokenService implements TokenService {
  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService
  ) {}

  async generateTokens(
    userId: UserId,
    email: string,
    options?: GenerateTokensOptions
  ): Promise<Result<AuthTokens, AuthDomainError>> {
    try {
      const payload: JwtPayload = {
        sub: userId.value,
        email,
        ...(options?.isAnonymous && { isAnonymous: true }),
        ...(options?.familyId && { familyId: options.familyId }),
        ...(options?.client && { client: options.client }),
        ...(options?.familyIssuedAt !== undefined && {
          familyIssuedAt: options.familyIssuedAt,
        }),
      };
      const refresh = this.refreshTokenLifetime(
        payload,
        options?.refreshExpiresAt
      );

      const [accessToken, refreshToken] = await Promise.all([
        this.jwtService.signAsync(payload, {
          secret: this.configService.getOrThrow('JWT_SECRET'),
          expiresIn: this.configService.get('JWT_EXPIRES_IN', '15m'),
          algorithm: 'HS256',
          issuer: JWT_ISSUER,
          audience: JWT_AUDIENCE_ACCESS,
        }),
        this.jwtService.signAsync(refresh.payload, {
          secret: this.configService.getOrThrow('JWT_REFRESH_SECRET'),
          expiresIn: refresh.expiresIn,
          algorithm: 'HS256',
          issuer: JWT_ISSUER,
          audience: JWT_AUDIENCE_REFRESH,
          jwtid: randomUUID(),
        }),
      ]);

      return ok({ accessToken, refreshToken });
    } catch {
      return err(AuthErrors.invalidRefreshToken());
    }
  }

  async verifyRefreshToken(
    token: string
  ): Promise<Result<JwtPayload, AuthDomainError>> {
    try {
      const payload = await this.jwtService.verifyAsync<JwtPayload>(token, {
        secret: this.configService.getOrThrow('JWT_REFRESH_SECRET'),
        algorithms: ['HS256'],
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE_REFRESH,
      });

      return ok({
        sub: payload.sub,
        email: payload.email,
        ...(payload.isAnonymous && { isAnonymous: true }),
        ...(payload.familyId && { familyId: payload.familyId }),
        ...(payload.client === 'native' && { client: payload.client }),
        ...(typeof payload.familyIssuedAt === 'number' && {
          familyIssuedAt: payload.familyIssuedAt,
        }),
      });
    } catch {
      return err(AuthErrors.invalidRefreshToken());
    }
  }

  private refreshTokenLifetime(
    payload: JwtPayload,
    refreshExpiresAt: Date | undefined
  ): {
    payload: JwtPayload;
    expiresIn: NonNullable<JwtSignOptions['expiresIn']>;
  } {
    if (!refreshExpiresAt) {
      return {
        payload,
        expiresIn: this.configService.get('JWT_REFRESH_EXPIRES_IN', '7d'),
      };
    }
    const issuedAt = Math.floor(Date.now() / MS_PER_SECOND);
    return {
      payload: { ...payload, iat: issuedAt },
      expiresIn:
        Math.ceil(refreshExpiresAt.getTime() / MS_PER_SECOND) - issuedAt,
    };
  }
}

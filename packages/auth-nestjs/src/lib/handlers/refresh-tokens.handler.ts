import {
  AuthErrors,
  AuthEventName,
  REFRESH_TOKEN_GRACE_MS,
  TokenRefreshedEvent,
  UserId,
} from '@jovandyaz/auth/server';
import type { AuthDomainError, AuthTokens } from '@jovandyaz/auth/server';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { err, ok, type Result } from 'neverthrow';

import {
  SESSION_REPOSITORY,
  TOKEN_HASHER,
  TOKEN_SERVICE,
  USER_REPOSITORY,
} from '../constants';
import type {
  SessionEntity,
  SessionRepository,
} from '../ports/session.repository';
import type { JwtPayload, TokenService } from '../ports/token.service';
import type { UserRepository } from '../ports/user.repository';
import { TokenHasher } from '../services/token-hasher.service';
import {
  createSessionWithTokens,
  resolveSessionExpiry,
} from './shared/create-session';

function hasOutlivedAbsoluteLifetime(payload: JwtPayload): boolean {
  if (payload.client !== 'native') {
    return false;
  }
  if (payload.familyIssuedAt === undefined) {
    return true;
  }
  const now = Date.now();
  const expiresAt = resolveSessionExpiry({
    client: payload.client,
    isAnonymous: payload.isAnonymous === true,
    familyIssuedAt: payload.familyIssuedAt,
    now,
  });
  return expiresAt.getTime() <= now;
}

@Injectable()
export class RefreshTokensHandler {
  private readonly logger = new Logger(RefreshTokensHandler.name);

  constructor(
    @Inject(USER_REPOSITORY) private readonly userRepository: UserRepository,
    @Inject(TOKEN_SERVICE) private readonly tokenService: TokenService,
    @Inject(SESSION_REPOSITORY)
    private readonly sessionRepository: SessionRepository,
    @Inject(TOKEN_HASHER) private readonly tokenHasher: TokenHasher,
    private readonly eventEmitter: EventEmitter2
  ) {}

  async execute(
    refreshToken: string
  ): Promise<Result<AuthTokens, AuthDomainError>> {
    const verifyResult =
      await this.tokenService.verifyRefreshToken(refreshToken);
    if (verifyResult.isErr()) {
      return err(verifyResult.error);
    }
    const payload = verifyResult.value;
    const userId = UserId.fromTrusted(payload.sub);

    const tokenHash = this.tokenHasher.hash(refreshToken);
    const session =
      await this.sessionRepository.findByRefreshTokenHash(tokenHash);

    if (!session) {
      return this.handleMissingSession(payload);
    }

    if (hasOutlivedAbsoluteLifetime(payload)) {
      await this.sessionRepository.deleteByFamilyId(session.familyId);
      return err(AuthErrors.sessionExpired());
    }

    if (session.expiresAt < new Date()) {
      await this.sessionRepository.deleteById(session.id);
      return err(AuthErrors.sessionExpired());
    }

    if (session.rotatedAt) {
      return this.handleRotatedSession(payload, session, session.rotatedAt);
    }

    const user = await this.userRepository.findById(userId);
    if (!user) {
      await this.sessionRepository.deleteById(session.id);
      return err(AuthErrors.userNotFound(payload.sub));
    }

    const rotatedResult = await this.issueRotatedTokens(payload, session);
    if (rotatedResult.isOk()) {
      try {
        await this.sessionRepository.markRotated(session.id);
      } catch (error) {
        this.logger.warn(
          `Failed to mark session ${session.id} rotated after refresh`,
          error
        );
      }
    }
    return rotatedResult;
  }

  private async handleMissingSession(
    payload: JwtPayload
  ): Promise<Result<AuthTokens, AuthDomainError>> {
    // Revoke only the token's family, never every session the user owns. A
    // legacy token (pre-rotation deploy) carries no family, so just reject it.
    if (!payload.familyId) {
      return err(AuthErrors.invalidRefreshToken());
    }
    this.logger.warn(
      `Refresh token reuse (no session) for user ${payload.sub}. Invalidating family ${payload.familyId}.`
    );
    await this.sessionRepository.deleteByFamilyId(payload.familyId);
    return err(AuthErrors.tokenReuseDetected(payload.sub));
  }

  private async handleRotatedSession(
    payload: JwtPayload,
    session: SessionEntity,
    rotatedAt: Date
  ): Promise<Result<AuthTokens, AuthDomainError>> {
    const withinGrace =
      Date.now() - rotatedAt.getTime() <= REFRESH_TOKEN_GRACE_MS;

    if (withinGrace) {
      return this.issueRotatedTokens(payload, session);
    }

    this.logger.warn(
      `Refresh token reuse for user ${payload.sub}. Invalidating family ${session.familyId}.`
    );
    await this.sessionRepository.deleteByFamilyId(session.familyId);
    return err(AuthErrors.tokenReuseDetected(payload.sub));
  }

  private async issueRotatedTokens(
    payload: JwtPayload,
    session: SessionEntity
  ): Promise<Result<AuthTokens, AuthDomainError>> {
    const tokensResult = await createSessionWithTokens(
      {
        tokenService: this.tokenService,
        sessionRepository: this.sessionRepository,
        tokenHasher: this.tokenHasher,
      },
      {
        userId: payload.sub,
        email: payload.email,
        familyId: session.familyId,
        userAgent: session.userAgent ?? undefined,
        ipAddress: session.ipAddress ?? undefined,
        ...(payload.isAnonymous && { isAnonymous: true }),
        client: payload.client,
        familyIssuedAt: payload.familyIssuedAt,
      }
    );
    if (tokensResult.isErr()) {
      return err(tokensResult.error);
    }

    try {
      await this.sessionRepository.deleteRotatedBefore(
        new Date(Date.now() - REFRESH_TOKEN_GRACE_MS)
      );
    } catch (error) {
      this.logger.warn('Failed to prune rotated sessions after refresh', error);
    }

    this.eventEmitter.emit(
      AuthEventName.TOKEN_REFRESH,
      new TokenRefreshedEvent(payload.sub, new Date())
    );

    return ok(tokensResult.value);
  }
}

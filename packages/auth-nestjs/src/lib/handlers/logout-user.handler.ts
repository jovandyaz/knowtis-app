import { AuthEventName, UserLoggedOutEvent } from '@jovandyaz/auth/server';
import type { AuthDomainError } from '@jovandyaz/auth/server';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ok, type Result } from 'neverthrow';

import { SESSION_REPOSITORY, TOKEN_HASHER, TOKEN_SERVICE } from '../constants';
import type {
  SessionEntity,
  SessionRepository,
} from '../ports/session.repository';
import type { TokenService } from '../ports/token.service';
import { TokenHasher } from '../services/token-hasher.service';

@Injectable()
export class LogoutUserHandler {
  private readonly logger = new Logger(LogoutUserHandler.name);

  constructor(
    @Inject(SESSION_REPOSITORY)
    private readonly sessionRepository: SessionRepository,
    @Inject(TOKEN_SERVICE) private readonly tokenService: TokenService,
    @Inject(TOKEN_HASHER) private readonly tokenHasher: TokenHasher,
    private readonly eventEmitter: EventEmitter2
  ) {}

  async execute(refreshToken: string): Promise<Result<void, AuthDomainError>> {
    const userId = await this.endSession(refreshToken);

    if (userId) {
      this.eventEmitter.emit(
        AuthEventName.LOGOUT,
        new UserLoggedOutEvent(userId, new Date())
      );
    } else {
      this.logger.warn(
        'Logout attempted with a refresh token that has no matching session'
      );
    }

    return ok(undefined);
  }

  /** Ends a session whose tokens were never handed out: nobody logged out. */
  async discard(refreshToken: string): Promise<void> {
    await this.endSession(refreshToken);
  }

  private async endSession(refreshToken: string): Promise<string | null> {
    const tokenHash = this.tokenHasher.hash(refreshToken);
    const login =
      (await this.sessionRepository.findByRefreshTokenHash(tokenHash)) ??
      (await this.readSignedLogin(refreshToken));

    if (!login) {
      return null;
    }
    const ended = await this.sessionRepository.deleteByFamilyId(login.familyId);
    return ended ? login.userId : null;
  }

  /** A recovery deletes the successor its owner may still hold, so a missing row does not mean the family is over. */
  private async readSignedLogin(
    refreshToken: string
  ): Promise<Pick<SessionEntity, 'userId' | 'familyId'> | null> {
    const verified = await this.tokenService.verifyRefreshToken(refreshToken);
    if (verified.isErr() || !verified.value.familyId) {
      return null;
    }
    return { userId: verified.value.sub, familyId: verified.value.familyId };
  }
}

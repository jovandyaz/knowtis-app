import { AuthEventName, UserLoggedOutEvent } from '@jovandyaz/auth/server';
import type { AuthDomainError } from '@jovandyaz/auth/server';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ok, type Result } from 'neverthrow';

import { SESSION_REPOSITORY, TOKEN_SERVICE } from '../constants';
import type { SessionRepository } from '../ports/session.repository';
import type { TokenService } from '../ports/token.service';

@Injectable()
export class LogoutUserHandler {
  private readonly logger = new Logger(LogoutUserHandler.name);

  constructor(
    @Inject(SESSION_REPOSITORY)
    private readonly sessionRepository: SessionRepository,
    @Inject(TOKEN_SERVICE) private readonly tokenService: TokenService,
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

  /** The signed claim names the family, not the row: a recovery may have deleted the row, and a row outlives the token until the nightly cleanup. */
  private async endSession(refreshToken: string): Promise<string | null> {
    const verified = await this.tokenService.verifyRefreshToken(refreshToken);
    if (verified.isErr() || !verified.value.familyId) {
      return null;
    }
    const { sub, familyId } = verified.value;
    const ended = await this.sessionRepository.deleteByFamilyId(familyId);
    return ended ? sub : null;
  }
}

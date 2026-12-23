import {
  AuthErrorCodes,
  AuthErrors,
  AuthEventName,
  Email,
  LoginFailedEvent,
  UserLoggedInEvent,
} from '@jovandyaz/auth/server';
import type {
  AuthDomainError,
  AuthTokens,
  SessionContext,
} from '@jovandyaz/auth/server';
import { Inject, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { err, ok, type Result } from 'neverthrow';

import {
  PASSWORD_HASHER,
  SESSION_REPOSITORY,
  TOKEN_HASHER,
  TOKEN_SERVICE,
  USER_REPOSITORY,
} from '../constants';
import type { PasswordHasher } from '../ports/password-hasher.port';
import type { SessionRepository } from '../ports/session.repository';
import type { TokenService } from '../ports/token.service';
import type { UserRepository } from '../ports/user.repository';
import { TokenHasher } from '../services/token-hasher.service';
import { signSession } from './shared/create-session';

export interface ValidateUserInput {
  readonly email: string;
  readonly password: string;
  readonly ipAddress?: string | undefined;
  readonly userAgent?: string | undefined;
}

export interface ValidatedUser {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly avatarUrl: string | null;
}

export interface LoginUserOutput {
  readonly user: ValidatedUser;
  readonly tokens: AuthTokens;
}

@Injectable()
export class LoginUserHandler {
  private dummyHashPromise: Promise<string | null> | null = null;
  /** The hash each validated user was checked against, kept off an object that ends up on the request. */
  private readonly verifiedHashes = new WeakMap<ValidatedUser, string>();

  constructor(
    @Inject(USER_REPOSITORY) private readonly userRepository: UserRepository,
    @Inject(PASSWORD_HASHER) private readonly passwordHasher: PasswordHasher,
    @Inject(TOKEN_SERVICE) private readonly tokenService: TokenService,
    @Inject(SESSION_REPOSITORY)
    private readonly sessionRepository: SessionRepository,
    @Inject(TOKEN_HASHER) private readonly tokenHasher: TokenHasher,
    private readonly eventEmitter: EventEmitter2
  ) {}

  /** Burn a bcrypt comparison on the unknown-user path so login latency
   * cannot distinguish registered from unregistered emails. */
  private async equalizeTiming(password: string): Promise<void> {
    this.dummyHashPromise ??= this.passwordHasher
      .hash('knowtis-timing-equalization-dummy')
      .then((result) => (result.isOk() ? result.value : null));
    const dummyHash = await this.dummyHashPromise;
    if (dummyHash === null) {
      this.dummyHashPromise = null;
      return;
    }
    await this.passwordHasher.verify(password, dummyHash);
  }

  async validateCredentials(
    input: ValidateUserInput
  ): Promise<Result<ValidatedUser, AuthDomainError>> {
    const emailResult = Email.create(input.email);
    if (emailResult.isErr()) {
      this.emitLoginFailed(input.email, {
        ipAddress: input.ipAddress,
        userAgent: input.userAgent,
      });
      return err(AuthErrors.invalidCredentials());
    }
    const email = emailResult.value;

    const user = await this.userRepository.findByEmail(email);
    if (!user || !user.passwordHash) {
      await this.equalizeTiming(input.password);
      this.emitLoginFailed(input.email, {
        ipAddress: input.ipAddress,
        userAgent: input.userAgent,
      });
      return err(AuthErrors.invalidCredentials());
    }

    const verifyResult = await this.passwordHasher.verify(
      input.password,
      user.passwordHash
    );
    if (verifyResult.isErr()) {
      this.emitLoginFailed(input.email, {
        ipAddress: input.ipAddress,
        userAgent: input.userAgent,
      });
      return err(AuthErrors.invalidCredentials());
    }
    if (!verifyResult.value) {
      this.emitLoginFailed(input.email, {
        ipAddress: input.ipAddress,
        userAgent: input.userAgent,
      });
      return err(AuthErrors.invalidCredentials());
    }

    const validated: ValidatedUser = {
      id: user.id,
      email: user.email,
      name: user.name,
      avatarUrl: user.avatarUrl,
    };
    this.verifiedHashes.set(validated, user.passwordHash);
    return ok(validated);
  }

  /** Takes the very object `validateCredentials` returned: a copy has no verified password and is refused. */
  async login(
    user: ValidatedUser,
    context: SessionContext = {}
  ): Promise<Result<LoginUserOutput, AuthDomainError>> {
    const passwordHash = this.verifiedHashes.get(user);
    if (passwordHash === undefined) {
      this.emitLoginFailed(user.email, context);
      return err(AuthErrors.invalidCredentials());
    }

    const signed = await signSession(
      { tokenService: this.tokenService, tokenHasher: this.tokenHasher },
      {
        userId: user.id,
        email: user.email,
        userAgent: context.userAgent,
        ipAddress: context.ipAddress,
        client: context.client,
      }
    );
    if (signed.isErr()) {
      return err(signed.error);
    }

    const stored = await this.sessionRepository.createIfPasswordUnchanged(
      signed.value.session,
      passwordHash
    );
    if (stored.isErr()) {
      if (stored.error.code === AuthErrorCodes.INVALID_CREDENTIALS) {
        this.emitLoginFailed(user.email, context);
      }
      return err(stored.error);
    }

    this.eventEmitter.emit(
      AuthEventName.LOGIN,
      new UserLoggedInEvent(
        user.id,
        user.email,
        context.ipAddress ?? '',
        context.userAgent ?? '',
        new Date()
      )
    );

    return ok({
      user,
      tokens: signed.value.tokens,
    });
  }

  private emitLoginFailed(
    email: string,
    context?: { ipAddress?: string | undefined; userAgent?: string | undefined }
  ): void {
    this.eventEmitter.emit(
      AuthEventName.LOGIN_FAILED,
      new LoginFailedEvent(
        email,
        context?.ipAddress ?? '',
        context?.userAgent ?? '',
        new Date()
      )
    );
  }
}

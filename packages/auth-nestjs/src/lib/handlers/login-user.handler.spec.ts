import {
  AuthErrors,
  AuthEventName,
  UserLoggedInEvent,
} from '@jovandyaz/auth/server';
import type { AuthDomainError, AuthTokens } from '@jovandyaz/auth/server';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { err, ok, type Result } from 'neverthrow';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PasswordHasher } from '../ports/password-hasher.port';
import type { SessionRepository } from '../ports/session.repository';
import type { TokenService } from '../ports/token.service';
import type { UserRepository } from '../ports/user.repository';
import { TokenHasher } from '../services/token-hasher.service';
import { LoginUserHandler } from './login-user.handler';

const TEST_KEY = 'PQV5tRVJdT2jlfeIfLDEUYt4RREaWnkTZuwZ1qGf5pI=';
const tokenHasher = new TokenHasher(TEST_KEY);

describe('LoginUserHandler.validateCredentials', () => {
  let userRepository: UserRepository;
  let passwordHasher: PasswordHasher;
  let handler: LoginUserHandler;

  beforeEach(() => {
    userRepository = {
      findByEmail: vi.fn().mockResolvedValue(null),
    } as unknown as UserRepository;
    passwordHasher = {
      hash: vi.fn().mockResolvedValue(ok('$2b$12$dummy-hash-value')),
      verify: vi.fn().mockResolvedValue(ok(false)),
    } as unknown as PasswordHasher;
    handler = new LoginUserHandler(
      userRepository,
      passwordHasher,
      {} as TokenService,
      {} as SessionRepository,
      tokenHasher,
      new EventEmitter2()
    );
  });

  it('should run a hash comparison even when the email is unknown', async () => {
    const result = await handler.validateCredentials({
      email: 'nobody@example.com',
      password: 'whatever-password',
    });
    expect(result.isErr()).toBe(true);
    expect(passwordHasher.verify).toHaveBeenCalledTimes(1);
    expect(passwordHasher.verify).toHaveBeenCalledWith(
      'whatever-password',
      '$2b$12$dummy-hash-value'
    );
  });

  it('should reuse the memoized dummy hash across attempts', async () => {
    await handler.validateCredentials({
      email: 'nobody@example.com',
      password: 'first',
    });
    await handler.validateCredentials({
      email: 'nobody@example.com',
      password: 'second',
    });
    expect(passwordHasher.hash).toHaveBeenCalledTimes(1);
    expect(passwordHasher.verify).toHaveBeenCalledTimes(2);
  });

  it('should compute the dummy hash only once under concurrent attempts', async () => {
    await Promise.all([
      handler.validateCredentials({
        email: 'nobody@example.com',
        password: 'first',
      }),
      handler.validateCredentials({
        email: 'nobody@example.com',
        password: 'second',
      }),
    ]);
    expect(passwordHasher.hash).toHaveBeenCalledTimes(1);
    expect(passwordHasher.verify).toHaveBeenCalledTimes(2);
  });

  it('should reset the dummy hash and skip verify when hashing fails', async () => {
    const failingHasher = {
      hash: vi.fn().mockResolvedValue(err(AuthErrors.invalidPassword())),
      verify: vi.fn().mockResolvedValue(ok(false)),
    } as unknown as PasswordHasher;
    const failingHandler = new LoginUserHandler(
      userRepository,
      failingHasher,
      {} as TokenService,
      {} as SessionRepository,
      tokenHasher,
      new EventEmitter2()
    );

    const first = await failingHandler.validateCredentials({
      email: 'nobody@example.com',
      password: 'whatever-password',
    });
    expect(first.isErr()).toBe(true);
    expect(failingHasher.verify).not.toHaveBeenCalled();

    failingHasher.hash = vi
      .fn()
      .mockResolvedValue(ok('$2b$12$dummy-hash-value'));
    await failingHandler.validateCredentials({
      email: 'nobody@example.com',
      password: 'retry-password',
    });
    expect(failingHasher.hash).toHaveBeenCalledTimes(1);
    expect(failingHasher.verify).toHaveBeenCalledTimes(1);
  });
});

describe('LoginUserHandler.login', () => {
  const USER = {
    id: 'user-1',
    email: 'u@example.com',
    name: 'U',
    avatarUrl: null,
    passwordHash: 'verified-hash',
  };

  function createLogin(
    results: {
      tokens?: Result<AuthTokens, AuthDomainError>;
      session?: Result<{ id: string }, AuthDomainError>;
    } = {}
  ) {
    const tokenService = {
      generateTokens: vi
        .fn()
        .mockResolvedValue(
          results.tokens ?? ok({ accessToken: 'at', refreshToken: 'rt' })
        ),
    } as unknown as TokenService;
    const eventEmitter = new EventEmitter2();
    const emit = vi.spyOn(eventEmitter, 'emit');
    const createIfPasswordUnchanged = vi
      .fn()
      .mockResolvedValue(results.session ?? ok({ id: 's1' }));
    const handler = new LoginUserHandler(
      {} as UserRepository,
      {} as PasswordHasher,
      tokenService,
      { createIfPasswordUnchanged } as unknown as SessionRepository,
      tokenHasher,
      eventEmitter
    );
    return { handler, tokenService, createIfPasswordUnchanged, emit };
  }

  it('forwards a native client to the session it opens', async () => {
    const { handler, tokenService, emit } = createLogin();

    const result = await handler.login(USER, { client: 'native' });

    expect(result.isOk()).toBe(true);
    expect(tokenService.generateTokens).toHaveBeenCalledWith(
      expect.objectContaining({ value: 'user-1' }),
      'u@example.com',
      expect.objectContaining({ client: 'native' })
    );
    expect(emit).toHaveBeenCalledWith(
      AuthEventName.LOGIN,
      expect.any(UserLoggedInEvent)
    );
  });

  it('binds the session to the verified hash and keeps the hash to itself', async () => {
    const { handler, createIfPasswordUnchanged } = createLogin();

    const result = await handler.login(USER);

    expect(createIfPasswordUnchanged).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        userId: 'user-1',
        refreshTokenHash: tokenHasher.hash('rt'),
      }),
      'verified-hash'
    );
    expect(result._unsafeUnwrap()).toStrictEqual({
      user: {
        id: 'user-1',
        email: 'u@example.com',
        name: 'U',
        avatarUrl: null,
      },
      tokens: { accessToken: 'at', refreshToken: 'rt' },
    });
  });

  it('announces a failed login when the password changed meanwhile', async () => {
    const { handler, emit } = createLogin({
      session: err(AuthErrors.invalidCredentials()),
    });

    const result = await handler.login(USER, { ipAddress: '203.0.113.7' });

    expect(result._unsafeUnwrapErr().code).toBe('INVALID_CREDENTIALS');
    expect(emit).toHaveBeenCalledExactlyOnceWith(
      AuthEventName.LOGIN_FAILED,
      expect.objectContaining({
        email: 'u@example.com',
        ipAddress: '203.0.113.7',
      })
    );
  });

  it('returns the token error and announces no login', async () => {
    const failure = AuthErrors.internalError('signing key unavailable');
    const { handler, emit } = createLogin({ tokens: err(failure) });

    const result = await handler.login(USER);

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toBe(failure);
    expect(emit).not.toHaveBeenCalled();
  });

  it('returns the persistence error and announces no login', async () => {
    const failure = AuthErrors.internalError('db unavailable');
    const { handler, emit } = createLogin({ session: err(failure) });

    const result = await handler.login(USER);

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toBe(failure);
    expect(emit).not.toHaveBeenCalled();
  });
});

import { AuthErrors } from '@jovandyaz/auth/server';
import { err, ok } from 'neverthrow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionRepository } from '../../ports/session.repository';
import type { TokenService } from '../../ports/token.service';
import { TokenHasher } from '../../services/token-hasher.service';
import {
  createSessionWithTokens,
  resolveSessionExpiry,
} from './create-session';

const TEST_KEY = 'PQV5tRVJdT2jlfeIfLDEUYt4RREaWnkTZuwZ1qGf5pI=';
const NOW = Date.parse('2026-12-20T12:00:00.000Z');
const NOW_SECONDS = 1_797_768_000;
const SEVENTY_FIVE_DAYS_AGO_SECONDS = 1_791_288_000;

describe('resolveSessionExpiry', () => {
  it('gives a web session seven days', () => {
    const expiresAt = resolveSessionExpiry({
      client: 'web',
      isAnonymous: false,
      familyIssuedAt: SEVENTY_FIVE_DAYS_AGO_SECONDS,
      now: NOW,
    });

    expect(expiresAt.toISOString()).toBe('2026-12-27T12:00:00.000Z');
  });

  it('gives a fresh native family thirty days', () => {
    const expiresAt = resolveSessionExpiry({
      client: 'native',
      isAnonymous: false,
      familyIssuedAt: NOW_SECONDS,
      now: NOW,
    });

    expect(expiresAt.toISOString()).toBe('2027-01-19T12:00:00.000Z');
  });

  it('caps a native family at ninety days from its start', () => {
    const expiresAt = resolveSessionExpiry({
      client: 'native',
      isAnonymous: false,
      familyIssuedAt: SEVENTY_FIVE_DAYS_AGO_SECONDS,
      now: NOW,
    });

    expect(expiresAt.toISOString()).toBe('2027-01-04T12:00:00.000Z');
  });

  it('gives a native guest thirty days past the ninety-day cap', () => {
    const expiresAt = resolveSessionExpiry({
      client: 'native',
      isAnonymous: true,
      familyIssuedAt: SEVENTY_FIVE_DAYS_AGO_SECONDS,
      now: NOW,
    });

    expect(expiresAt.toISOString()).toBe('2027-01-19T12:00:00.000Z');
  });
});

describe('createSessionWithTokens', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date'],
      now: new Date('2026-12-20T12:00:00.750Z'),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createDeps() {
    return {
      tokenService: {
        generateTokens: vi
          .fn()
          .mockResolvedValue(ok({ accessToken: 'at', refreshToken: 'rt' })),
      } as unknown as TokenService,
      sessionRepository: {
        create: vi.fn().mockResolvedValue(ok({ id: 's1' })),
      } as unknown as SessionRepository,
      tokenHasher: new TokenHasher(TEST_KEY),
    };
  }

  it('starts a native family now and expires its refresh token with the session', async () => {
    const deps = createDeps();
    const expiresAt = new Date('2027-01-19T12:00:00.750Z');

    const result = await createSessionWithTokens(deps, {
      userId: 'user-1',
      email: 'u@example.com',
      client: 'native',
    });

    expect(result.isOk()).toBe(true);
    expect(deps.tokenService.generateTokens).toHaveBeenCalledWith(
      expect.objectContaining({ value: 'user-1' }),
      'u@example.com',
      {
        familyId: expect.any(String),
        client: 'native',
        familyIssuedAt: NOW_SECONDS,
        refreshExpiresAt: expiresAt,
      }
    );
    expect(deps.sessionRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({ expiresAt })
    );
  });

  it('keeps a web session at seven days and free of native claims', async () => {
    const deps = createDeps();

    const result = await createSessionWithTokens(deps, {
      userId: 'user-1',
      email: 'u@example.com',
    });

    expect(result.isOk()).toBe(true);
    expect(deps.tokenService.generateTokens).toHaveBeenCalledWith(
      expect.objectContaining({ value: 'user-1' }),
      'u@example.com',
      { familyId: expect.any(String) }
    );
    expect(deps.sessionRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        expiresAt: new Date('2026-12-27T12:00:00.750Z'),
      })
    );
  });

  it('returns the token error without persisting a session', async () => {
    const deps = createDeps();
    const failure = AuthErrors.internalError('signing key unavailable');
    vi.mocked(deps.tokenService.generateTokens).mockResolvedValue(err(failure));

    const result = await createSessionWithTokens(deps, {
      userId: 'user-1',
      email: 'u@example.com',
    });

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toBe(failure);
    expect(deps.sessionRepository.create).not.toHaveBeenCalled();
  });

  it('returns the persistence error instead of the tokens it generated', async () => {
    const deps = createDeps();
    const failure = AuthErrors.internalError('db unavailable');
    vi.mocked(deps.sessionRepository.create).mockResolvedValue(err(failure));

    const result = await createSessionWithTokens(deps, {
      userId: 'user-1',
      email: 'u@example.com',
    });

    expect(deps.tokenService.generateTokens).toHaveBeenCalledOnce();
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toBe(failure);
  });
});

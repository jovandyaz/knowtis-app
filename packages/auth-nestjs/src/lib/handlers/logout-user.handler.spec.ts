import {
  AuthErrors,
  AuthEventName,
  UserLoggedOutEvent,
} from '@jovandyaz/auth/server';
import type { AuthDomainError } from '@jovandyaz/auth/server';
import { Logger } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import { err, ok, type Result } from 'neverthrow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionRepository } from '../ports/session.repository';
import type { JwtPayload, TokenService } from '../ports/token.service';
import { LogoutUserHandler } from './logout-user.handler';

const REFRESH_TOKEN = 'refresh-token';
const SIGNED = {
  sub: 'user-1',
  email: 'u@example.com',
  familyId: 'fam-1',
} as JwtPayload;

function setup(
  verified: Result<JwtPayload, AuthDomainError>,
  { deleted }: { deleted: boolean }
) {
  const deleteByFamilyId = vi.fn().mockResolvedValue(deleted);
  const emit = vi.fn();
  const handler = new LogoutUserHandler(
    { deleteByFamilyId } as unknown as SessionRepository,
    {
      verifyRefreshToken: vi.fn().mockResolvedValue(verified),
    } as unknown as TokenService,
    { emit } as unknown as EventEmitter2
  );
  return { handler, deleteByFamilyId, emit };
}

describe('LogoutUserHandler', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function expectLoggedOut(emit: ReturnType<typeof vi.fn>) {
    expect(emit).toHaveBeenCalledExactlyOnceWith(
      AuthEventName.LOGOUT,
      expect.any(UserLoggedOutEvent)
    );
    expect(emit.mock.calls[0]?.[1]).toMatchObject({ userId: 'user-1' });
    expect(warn).not.toHaveBeenCalled();
  }

  function expectNothingEnded(emit: ReturnType<typeof vi.fn>) {
    expect(emit).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'Logout attempted with a refresh token that has no matching session'
    );
  }

  it('ends the family a valid token names', async () => {
    const { handler, deleteByFamilyId, emit } = setup(ok(SIGNED), {
      deleted: true,
    });

    const result = await handler.execute(REFRESH_TOKEN);

    expect(result.isOk()).toBe(true);
    expect(deleteByFamilyId).toHaveBeenCalledExactlyOnceWith('fam-1');
    expectLoggedOut(emit);
  });

  it('warns instead of reporting a logout when the family is already gone', async () => {
    const { handler, emit } = setup(ok(SIGNED), { deleted: false });

    const result = await handler.execute(REFRESH_TOKEN);

    expect(result.isOk()).toBe(true);
    expectNothingEnded(emit);
  });

  it.each([
    {
      token: 'an invalid or expired token',
      verified: err(AuthErrors.invalidRefreshToken()),
    },
    {
      token: 'a token signed without a family',
      verified: ok({ sub: 'user-1', email: 'u@example.com' } as JwtPayload),
    },
  ])('revokes nothing and warns for $token', async ({ verified }) => {
    const { handler, deleteByFamilyId, emit } = setup(verified, {
      deleted: true,
    });

    const result = await handler.execute(REFRESH_TOKEN);

    expect(result.isOk()).toBe(true);
    expect(deleteByFamilyId).not.toHaveBeenCalled();
    expectNothingEnded(emit);
  });

  it('ends a session nobody received without reporting a logout', async () => {
    const { handler, deleteByFamilyId, emit } = setup(ok(SIGNED), {
      deleted: true,
    });

    await handler.discard(REFRESH_TOKEN);

    expect(deleteByFamilyId).toHaveBeenCalledExactlyOnceWith('fam-1');
    expect(emit).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});

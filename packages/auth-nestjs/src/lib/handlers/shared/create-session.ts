import { randomUUID } from 'node:crypto';

import {
  NATIVE_SESSION_ABSOLUTE_MS,
  NATIVE_SESSION_IDLE_MS,
  SESSION_EXPIRY_MS,
  UserId,
} from '@jovandyaz/auth/server';
import type {
  AuthDomainError,
  AuthTokens,
  SessionClient,
} from '@jovandyaz/auth/server';
import { err, ok, type Result } from 'neverthrow';

import type {
  CreateSessionData,
  SessionRepository,
} from '../../ports/session.repository';
import type { TokenService } from '../../ports/token.service';
import { TokenHasher } from '../../services/token-hasher.service';

const MS_PER_SECOND = 1000;

interface SignSessionDeps {
  tokenService: TokenService;
  tokenHasher: TokenHasher;
}

interface CreateSessionDeps extends SignSessionDeps {
  sessionRepository: SessionRepository;
}

interface CreateSessionParams {
  userId: string;
  email: string;
  userAgent?: string | undefined;
  ipAddress?: string | undefined;
  isAnonymous?: boolean | undefined;
  familyId?: string | undefined;
  client?: SessionClient | undefined;
  familyIssuedAt?: number | undefined;
}

interface SignedSession {
  readonly tokens: AuthTokens;
  readonly session: CreateSessionData;
}

export function resolveSessionExpiry(params: {
  client: SessionClient;
  isAnonymous: boolean;
  familyIssuedAt: number;
  now: number;
}): Date {
  if (params.client === 'web') {
    return new Date(params.now + SESSION_EXPIRY_MS);
  }
  const idleExpiry = params.now + NATIVE_SESSION_IDLE_MS;
  if (params.isAnonymous) {
    return new Date(idleExpiry);
  }
  return new Date(
    Math.min(
      idleExpiry,
      params.familyIssuedAt * MS_PER_SECOND + NATIVE_SESSION_ABSOLUTE_MS
    )
  );
}

export async function signSession(
  deps: SignSessionDeps,
  params: CreateSessionParams
): Promise<Result<SignedSession, AuthDomainError>> {
  const now = Date.now();
  const familyId = params.familyId ?? randomUUID();
  const client = params.client ?? 'web';
  const familyIssuedAt =
    params.familyIssuedAt ?? Math.floor(now / MS_PER_SECOND);
  const expiresAt = resolveSessionExpiry({
    client,
    isAnonymous: params.isAnonymous === true,
    familyIssuedAt,
    now,
  });

  const tokensResult = await deps.tokenService.generateTokens(
    UserId.fromTrusted(params.userId),
    params.email,
    {
      familyId,
      ...(params.isAnonymous && { isAnonymous: true }),
      ...(client === 'native' && {
        client,
        familyIssuedAt,
        refreshExpiresAt: expiresAt,
      }),
    }
  );
  if (tokensResult.isErr()) {
    return err(tokensResult.error);
  }

  const tokens = tokensResult.value;

  return ok({
    tokens,
    session: {
      userId: params.userId,
      familyId,
      refreshTokenHash: deps.tokenHasher.hash(tokens.refreshToken),
      userAgent: params.userAgent,
      ipAddress: params.ipAddress,
      expiresAt,
    },
  });
}

export async function createSessionWithTokens(
  deps: CreateSessionDeps,
  params: CreateSessionParams
): Promise<Result<AuthTokens, AuthDomainError>> {
  const signed = await signSession(deps, params);
  if (signed.isErr()) {
    return err(signed.error);
  }

  const stored = await deps.sessionRepository.create(signed.value.session);
  if (stored.isErr()) {
    return err(stored.error);
  }

  return ok(signed.value.tokens);
}

import type { AuthDomainError } from '@jovandyaz/auth/server';
import type { Result } from 'neverthrow';

export interface SessionEntity {
  readonly id: string;
  readonly userId: string;
  readonly familyId: string;
  readonly refreshTokenHash: string;
  readonly rotatedAt: Date | null;
  readonly userAgent: string | null;
  readonly ipAddress: string | null;
  readonly expiresAt: Date;
  readonly createdAt: Date;
}

export interface CreateSessionData {
  readonly userId: string;
  readonly familyId: string;
  readonly refreshTokenHash: string;
  readonly userAgent?: string | undefined;
  readonly ipAddress?: string | undefined;
  readonly expiresAt: Date;
}

export type RotationOutcome =
  | 'rotated'
  | 'grace'
  | 'recovered'
  | 'reused'
  | 'missing';

export interface RotateSessionData {
  readonly presentedTokenHash: string;
  readonly graceMs: number;
  readonly recoverUnconfirmed: boolean;
  readonly successor: CreateSessionData;
}

export interface SessionRepository {
  create(
    data: CreateSessionData
  ): Promise<Result<SessionEntity, AuthDomainError>>;
  /**
   * Stores the session only while the user still has `passwordHash`, and fails
   * with `INVALID_CREDENTIALS` otherwise. The check must hold until the session
   * is stored, so the revocation that follows a password change always sees it.
   */
  createIfPasswordUnchanged(
    data: CreateSessionData,
    passwordHash: string
  ): Promise<Result<SessionEntity, AuthDomainError>>;
  findByRefreshTokenHash(hash: string): Promise<SessionEntity | null>;
  hasLiveSessionForFamily(familyId: string): Promise<boolean>;
  /**
   * `reused` and `missing` stored nothing and leave no session in the family.
   * `reused` revoked it, and logs so first: a failed revoke must not hide the
   * signal. `missing` found it already gone.
   */
  rotate(
    data: RotateSessionData
  ): Promise<Result<RotationOutcome, AuthDomainError>>;
  deleteById(id: string): Promise<void>;
  /** Whether the family still had a session to delete. */
  deleteByFamilyId(familyId: string): Promise<boolean>;
  deleteAllByUserId(userId: string): Promise<void>;
  deleteAllByUserIdExceptFamily(
    userId: string,
    familyId: string
  ): Promise<void>;
  deleteExpired(now: Date): Promise<void>;
}

import type {
  CreateSessionData,
  RotateSessionData,
  RotationOutcome,
  SessionEntity,
  SessionRepository,
} from '@jovandyaz/auth-nestjs';
import { AuthErrors } from '@jovandyaz/auth/server';
import type { AuthDomainError } from '@jovandyaz/auth/server';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, exists, gt, gte, isNull, lt, ne, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { err, ok, type Result } from 'neverthrow';

import { databaseDiagnostics } from '../../../../core/errors/database-diagnostics';
import {
  DATABASE_CONNECTION,
  sessions,
  users,
  type Database,
} from '../../../../database';

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

interface PresentedSession {
  readonly id: string;
  readonly outcome: Exclude<RotationOutcome, 'missing'>;
}

const graceStart = (graceMs: number) =>
  sql`clock_timestamp() - ${graceMs} * interval '1 millisecond'`;

@Injectable()
export class DrizzleSessionRepository implements SessionRepository {
  private readonly logger = new Logger(DrizzleSessionRepository.name);

  constructor(
    @Inject(DATABASE_CONNECTION)
    private readonly db: Database
  ) {}

  async create(
    data: CreateSessionData
  ): Promise<Result<SessionEntity, AuthDomainError>> {
    try {
      const result = await this.db
        .insert(sessions)
        .values(this.mapToRow(data))
        .returning();

      const session = result[0];
      return ok(this.mapToEntity(session));
    } catch (error) {
      return this.failedToCreate(data, error);
    }
  }

  async createIfPasswordUnchanged(
    data: CreateSessionData,
    passwordHash: string
  ): Promise<Result<SessionEntity, AuthDomainError>> {
    try {
      const session = await this.db.transaction(async (tx) => {
        // A key share would not do: it ignores a password change, so after a
        // wait it returns the row as the statement first saw it, old hash
        // included.
        const [owner] = await tx
          .select({ id: users.id })
          .from(users)
          .where(
            and(eq(users.id, data.userId), eq(users.passwordHash, passwordHash))
          )
          .for('share');
        if (!owner) {
          return null;
        }

        const [created] = await tx
          .insert(sessions)
          .values(this.mapToRow(data))
          .returning();
        return created;
      });

      return session
        ? ok(this.mapToEntity(session))
        : err(AuthErrors.invalidCredentials());
    } catch (error) {
      return this.failedToCreate(data, error);
    }
  }

  async findByRefreshTokenHash(hash: string): Promise<SessionEntity | null> {
    const result = await this.db
      .select()
      .from(sessions)
      .where(eq(sessions.refreshTokenHash, hash))
      .limit(1);

    if (result.length === 0) {
      return null;
    }

    return this.mapToEntity(result[0]);
  }

  async hasLiveSessionForFamily(familyId: string): Promise<boolean> {
    const result = await this.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.familyId, familyId),
          gt(sessions.expiresAt, new Date()),
          isNull(sessions.rotatedAt)
        )
      )
      .limit(1);

    return result.length > 0;
  }

  async rotate(
    data: RotateSessionData
  ): Promise<Result<RotationOutcome, AuthDomainError>> {
    try {
      return ok(await this.db.transaction((tx) => this.rotateIn(tx, data)));
    } catch (error) {
      this.logger.error({
        operation: 'rotateSession',
        userId: data.successor.userId,
        ...databaseDiagnostics(error),
      });
      return err(AuthErrors.internalError('Failed to rotate session'));
    }
  }

  async deleteById(id: string): Promise<void> {
    await this.db.delete(sessions).where(eq(sessions.id, id));
  }

  async deleteByFamilyId(familyId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await this.lockFamily(tx, familyId);
      const deleted = await tx
        .delete(sessions)
        .where(eq(sessions.familyId, familyId))
        .returning({ id: sessions.id });
      return deleted.length > 0;
    });
  }

  async deleteAllByUserId(userId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.lockOutRotations(tx, userId);
      await tx.delete(sessions).where(eq(sessions.userId, userId));
    });
  }

  async deleteAllByUserIdExceptFamily(
    userId: string,
    familyId: string
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.lockOutRotations(tx, userId);
      await tx
        .delete(sessions)
        .where(
          and(eq(sessions.userId, userId), ne(sessions.familyId, familyId))
        );
    });
  }

  async deleteExpired(now: Date): Promise<void> {
    await this.db.delete(sessions).where(lt(sessions.expiresAt, now));
  }

  private failedToCreate(
    data: CreateSessionData,
    error: unknown
  ): Result<never, AuthDomainError> {
    this.logger.error({
      operation: 'createSession',
      userId: data.userId,
      ...databaseDiagnostics(error),
    });
    return err(AuthErrors.internalError('Failed to create session'));
  }

  private async rotateIn(
    tx: Transaction,
    data: RotateSessionData
  ): Promise<RotationOutcome> {
    const { userId, familyId } = data.successor;

    // Queued refreshes would drain the pool. Only a rotation may give up: its
    // token stays live to try again, while a revocation cut short leaves
    // sessions open, the one a reused token triggers below included.
    await tx.execute(sql`set local lock_timeout = '5s'`);

    // Taken before any session is read or locked, the order a revoke-all and a
    // guest merge use: one already in flight is waited out here, so the reads
    // below see its deletes instead of outliving them.
    const [owner] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId))
      .for('key share');
    if (!owner) {
      return 'missing';
    }

    await this.lockFamily(tx, familyId);

    const presented = await this.findPresented(tx, data);
    if (!presented && !(await this.hasSessions(tx, familyId))) {
      return 'missing';
    }
    if (!presented || presented.outcome === 'reused') {
      this.logger.warn(
        `Refresh token reuse for user ${userId}. Invalidating family ${familyId}.`
      );
      await tx.execute(sql`set local lock_timeout = 0`);
      await tx.delete(sessions).where(eq(sessions.familyId, familyId));
      return 'reused';
    }

    const [successor] = await tx
      .insert(sessions)
      .values(this.mapToRow(data.successor))
      .returning({ id: sessions.id });

    if (presented.outcome !== 'grace') {
      await tx
        .update(sessions)
        .set({ rotatedAt: sql`clock_timestamp()` })
        .where(eq(sessions.id, presented.id));
    }
    if (presented.outcome === 'recovered') {
      await tx
        .delete(sessions)
        .where(
          and(
            eq(sessions.familyId, familyId),
            isNull(sessions.rotatedAt),
            ne(sessions.id, successor.id)
          )
        );
    }
    await tx
      .delete(sessions)
      .where(
        and(
          eq(sessions.familyId, familyId),
          ne(sessions.id, presented.id),
          lt(sessions.rotatedAt, graceStart(data.graceMs))
        )
      );

    return presented.outcome;
  }

  private async findPresented(
    tx: Transaction,
    { presentedTokenHash, graceMs, recoverUnconfirmed }: RotateSessionData
  ): Promise<PresentedSession | undefined> {
    const rotatedSince = alias(sessions, 'rotated_since');
    const isSuperseded = exists(
      tx
        .select({ id: rotatedSince.id })
        .from(rotatedSince)
        .where(
          and(
            eq(rotatedSince.familyId, sessions.familyId),
            ne(rotatedSince.id, sessions.id),
            gte(rotatedSince.rotatedAt, sessions.rotatedAt)
          )
        )
    );

    const [presented] = await tx
      .select({
        id: sessions.id,
        outcome: sql<PresentedSession['outcome']>`case
          when ${sessions.rotatedAt} is null then 'rotated'
          when ${sessions.rotatedAt} >= ${graceStart(graceMs)} then 'grace'
          when ${recoverUnconfirmed}::boolean and not ${isSuperseded} then 'recovered'
          else 'reused'
        end`,
      })
      .from(sessions)
      .where(eq(sessions.refreshTokenHash, presentedTokenHash));

    return presented;
  }

  private async hasSessions(
    tx: Transaction,
    familyId: string
  ): Promise<boolean> {
    const [session] = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.familyId, familyId))
      .limit(1);
    return session !== undefined;
  }

  private async lockFamily(tx: Transaction, familyId: string): Promise<void> {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${familyId}, 0))`
    );
  }

  /** Conflicts with the key share `rotateIn` takes: rotations in flight finish first, new ones wait. */
  private async lockOutRotations(
    tx: Transaction,
    userId: string
  ): Promise<void> {
    await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId))
      .for('update');
  }

  private mapToRow(data: CreateSessionData): typeof sessions.$inferInsert {
    return {
      userId: data.userId,
      familyId: data.familyId,
      refreshTokenHash: data.refreshTokenHash,
      userAgent: data.userAgent ?? null,
      ipAddress: data.ipAddress ?? null,
      expiresAt: data.expiresAt,
    };
  }

  private mapToEntity(session: typeof sessions.$inferSelect): SessionEntity {
    return {
      id: session.id,
      userId: session.userId,
      familyId: session.familyId,
      refreshTokenHash: session.refreshTokenHash,
      rotatedAt: session.rotatedAt,
      userAgent: session.userAgent,
      ipAddress: session.ipAddress,
      expiresAt: session.expiresAt,
      createdAt: session.createdAt,
    };
  }
}

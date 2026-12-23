import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, count, desc, eq, inArray, lte, max, or, sql } from 'drizzle-orm';
import { err, ok, type Result } from 'neverthrow';

import {
  ARTIFACT_TYPE,
  HTML_ARTIFACT_MAX_VERSIONS,
  type HtmlArtifactContent,
  type HtmlArtifactVersion,
  type HtmlArtifactVersionSummary,
  type SharedHtmlArtifactVersion,
} from '@knowtis/shared-types';

import { databaseDiagnostics } from '../../../../core/errors/database-diagnostics';
import {
  DATABASE_CONNECTION,
  type Database,
} from '../../../../database/database.module';
import {
  artifacts,
  artifactVersions,
} from '../../../../database/schema/artifacts.schema';
import {
  ArtifactErrors,
  type ArtifactDomainError,
} from '../../domain/errors/artifact.errors';
import type {
  HtmlArtifactRepository,
  NewHtmlVersion,
  SavedHtmlArtifact,
} from '../../domain/ports/html-artifact.repository';

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

const FIRST_VERSION = 1;

const SUMMARY_COLUMNS = {
  version: artifactVersions.version,
  sizeBytes: artifactVersions.sizeBytes,
  tainted: artifactVersions.tainted,
  model: artifactVersions.model,
  createdAt: artifactVersions.createdAt,
};

@Injectable()
export class DrizzleHtmlArtifactRepository implements HtmlArtifactRepository {
  private readonly logger = new Logger(DrizzleHtmlArtifactRepository.name);

  constructor(
    @Inject(DATABASE_CONNECTION)
    private readonly db: Database
  ) {}

  async create(
    artifact: { userId: string; sourceNoteId: string; title: string },
    version: NewHtmlVersion
  ): Promise<Result<SavedHtmlArtifact, ArtifactDomainError>> {
    return this.write('createHtmlArtifact', async (tx) => {
      const content: HtmlArtifactContent = { currentVersion: FIRST_VERSION };
      const [row] = await tx
        .insert(artifacts)
        .values({ ...artifact, type: ARTIFACT_TYPE.HTML, content })
        .returning({ id: artifacts.id });
      if (!row) {
        return err(
          ArtifactErrors.internalError('Failed to create HTML artifact')
        );
      }
      await tx
        .insert(artifactVersions)
        .values({ ...version, artifactId: row.id, version: FIRST_VERSION });
      return ok({ artifactId: row.id, version: FIRST_VERSION });
    });
  }

  async addVersion(
    artifactId: string,
    version: NewHtmlVersion
  ): Promise<Result<SavedHtmlArtifact, ArtifactDomainError>> {
    return this.write('addHtmlArtifactVersion', async (tx) => {
      if (!(await this.lock(tx, artifactId))) {
        return err(ArtifactErrors.notFound(artifactId));
      }

      const [same] = await tx
        .select({ version: artifactVersions.version })
        .from(artifactVersions)
        .where(
          and(
            eq(artifactVersions.artifactId, artifactId),
            eq(artifactVersions.sha256, version.sha256),
            or(
              eq(artifactVersions.tainted, true),
              eq(artifactVersions.tainted, version.tainted)
            )
          )
        )
        .orderBy(desc(artifactVersions.version))
        .limit(1);
      if (same) {
        return this.pointTo(tx, artifactId, same.version);
      }

      const [latest] = await tx
        .select({ version: max(artifactVersions.version) })
        .from(artifactVersions)
        .where(eq(artifactVersions.artifactId, artifactId));
      const next = (latest?.version ?? 0) + 1;

      await tx
        .insert(artifactVersions)
        .values({ ...version, artifactId, version: next });
      await tx
        .delete(artifactVersions)
        .where(
          and(
            eq(artifactVersions.artifactId, artifactId),
            lte(artifactVersions.version, next - HTML_ARTIFACT_MAX_VERSIONS)
          )
        );
      return this.pointTo(tx, artifactId, next);
    });
  }

  async setCurrentVersion(
    artifactId: string,
    version: number
  ): Promise<Result<SavedHtmlArtifact, ArtifactDomainError>> {
    return this.write('setCurrentHtmlArtifactVersion', async (tx) => {
      if (!(await this.lock(tx, artifactId))) {
        return err(ArtifactErrors.notFound(artifactId));
      }
      const [stored] = await tx
        .select({ version: artifactVersions.version })
        .from(artifactVersions)
        .where(
          and(
            eq(artifactVersions.artifactId, artifactId),
            eq(artifactVersions.version, version)
          )
        );
      return stored
        ? this.pointTo(tx, artifactId, stored.version)
        : err(ArtifactErrors.versionNotFound(version));
    });
  }

  async listVersions(
    artifactId: string,
    range: { offset: number; limit: number }
  ): Promise<{ items: HtmlArtifactVersionSummary[]; total: number }> {
    const ofArtifact = eq(artifactVersions.artifactId, artifactId);
    const [rows, [counted]] = await Promise.all([
      this.db
        .select(SUMMARY_COLUMNS)
        .from(artifactVersions)
        .where(ofArtifact)
        .orderBy(desc(artifactVersions.version))
        .limit(range.limit)
        .offset(range.offset),
      this.db
        .select({ total: count() })
        .from(artifactVersions)
        .where(ofArtifact),
    ]);

    return {
      items: rows.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
      })),
      total: counted?.total ?? 0,
    };
  }

  async findVersion(
    artifactId: string,
    version: number
  ): Promise<HtmlArtifactVersion | null> {
    const [row] = await this.db
      .select({ ...SUMMARY_COLUMNS, html: artifactVersions.html })
      .from(artifactVersions)
      .where(
        and(
          eq(artifactVersions.artifactId, artifactId),
          eq(artifactVersions.version, version)
        )
      );

    return row ? { ...row, createdAt: row.createdAt.toISOString() } : null;
  }

  async findCurrentVersions(
    artifactIds: string[]
  ): Promise<Map<string, SharedHtmlArtifactVersion>> {
    if (artifactIds.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .select({
        artifactId: artifactVersions.artifactId,
        version: artifactVersions.version,
        html: artifactVersions.html,
        tainted: artifactVersions.tainted,
      })
      .from(artifactVersions)
      .innerJoin(artifacts, eq(artifacts.id, artifactVersions.artifactId))
      .where(
        and(
          inArray(artifactVersions.artifactId, artifactIds),
          sql`${artifactVersions.version} = (${artifacts.content}->>'currentVersion')::integer`
        )
      );

    return new Map(
      rows.map(({ artifactId, ...current }) => [artifactId, current])
    );
  }

  private async lock(tx: Transaction, artifactId: string): Promise<boolean> {
    const rows = await tx
      .select({ id: artifacts.id })
      .from(artifacts)
      .where(
        and(
          eq(artifacts.id, artifactId),
          eq(artifacts.type, ARTIFACT_TYPE.HTML)
        )
      )
      .for('update');
    return rows.length > 0;
  }

  private async pointTo(
    tx: Transaction,
    artifactId: string,
    version: number
  ): Promise<Result<SavedHtmlArtifact, ArtifactDomainError>> {
    const content: HtmlArtifactContent = { currentVersion: version };
    await tx
      .update(artifacts)
      .set({ content, updatedAt: new Date() })
      .where(eq(artifacts.id, artifactId));
    return ok({ artifactId, version });
  }

  private async write(
    operation: string,
    run: (
      tx: Transaction
    ) => Promise<Result<SavedHtmlArtifact, ArtifactDomainError>>
  ): Promise<Result<SavedHtmlArtifact, ArtifactDomainError>> {
    try {
      return await this.db.transaction(run);
    } catch (error) {
      this.logger.error({ operation, ...databaseDiagnostics(error) });
      return err(ArtifactErrors.internalError('Failed to save HTML artifact'));
    }
  }
}

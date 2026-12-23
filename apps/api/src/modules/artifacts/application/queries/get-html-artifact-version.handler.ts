import { Inject, Injectable } from '@nestjs/common';
import { err, ok, type Result } from 'neverthrow';

import {
  ARTIFACT_TYPE,
  type HtmlArtifactVersion,
  type HtmlArtifactVersionPage,
} from '@knowtis/shared-types';

import {
  ArtifactErrors,
  type ArtifactDomainError,
} from '../../domain/errors/artifact.errors';
import {
  ARTIFACT_READ_REPOSITORY,
  type ArtifactEntity,
  type ArtifactReadRepository,
} from '../../domain/ports/artifact.repository';
import {
  HTML_ARTIFACT_REPOSITORY,
  type HtmlArtifactRepository,
} from '../../domain/ports/html-artifact.repository';
import { loadOwnedArtifact } from '../services/load-owned-artifact';

@Injectable()
export class GetHtmlArtifactVersionHandler {
  constructor(
    @Inject(ARTIFACT_READ_REPOSITORY)
    private readonly artifactRepository: ArtifactReadRepository,
    @Inject(HTML_ARTIFACT_REPOSITORY)
    private readonly htmlRepository: HtmlArtifactRepository
  ) {}

  async list(input: {
    artifactId: string;
    userId: string;
    page: number;
    limit: number;
  }): Promise<Result<HtmlArtifactVersionPage, ArtifactDomainError>> {
    const { artifactId, userId, page, limit } = input;
    const artifact = await this.load(artifactId, userId);
    if (artifact.isErr()) {
      return err(artifact.error);
    }
    const { items, total } = await this.htmlRepository.listVersions(
      artifactId,
      { offset: (page - 1) * limit, limit }
    );
    return ok({ items, total, page, limit });
  }

  async execute(input: {
    artifactId: string;
    userId: string;
    version: number;
  }): Promise<Result<HtmlArtifactVersion, ArtifactDomainError>> {
    const artifact = await this.load(input.artifactId, input.userId);
    if (artifact.isErr()) {
      return err(artifact.error);
    }
    const stored = await this.htmlRepository.findVersion(
      input.artifactId,
      input.version
    );
    return stored
      ? ok(stored)
      : err(ArtifactErrors.versionNotFound(input.version));
  }

  private load(
    artifactId: string,
    userId: string
  ): Promise<Result<ArtifactEntity, ArtifactDomainError>> {
    return loadOwnedArtifact(
      this.artifactRepository,
      artifactId,
      userId,
      ARTIFACT_TYPE.HTML
    );
  }
}

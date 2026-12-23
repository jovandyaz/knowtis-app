import { Inject, Injectable } from '@nestjs/common';
import { err, type Result } from 'neverthrow';

import { ARTIFACT_TYPE } from '@knowtis/shared-types';

import type { ArtifactDomainError } from '../../domain/errors/artifact.errors';
import {
  ARTIFACT_READ_REPOSITORY,
  type ArtifactReadRepository,
} from '../../domain/ports/artifact.repository';
import {
  HTML_ARTIFACT_REPOSITORY,
  type HtmlArtifactRepository,
  type SavedHtmlArtifact,
} from '../../domain/ports/html-artifact.repository';
import { loadOwnedArtifact } from '../services/load-owned-artifact';

@Injectable()
export class SetCurrentHtmlVersionHandler {
  constructor(
    @Inject(ARTIFACT_READ_REPOSITORY)
    private readonly artifactRepository: ArtifactReadRepository,
    @Inject(HTML_ARTIFACT_REPOSITORY)
    private readonly htmlRepository: HtmlArtifactRepository
  ) {}

  async execute(input: {
    artifactId: string;
    userId: string;
    version: number;
  }): Promise<Result<SavedHtmlArtifact, ArtifactDomainError>> {
    const artifact = await loadOwnedArtifact(
      this.artifactRepository,
      input.artifactId,
      input.userId,
      ARTIFACT_TYPE.HTML
    );
    if (artifact.isErr()) {
      return err(artifact.error);
    }
    return this.htmlRepository.setCurrentVersion(
      input.artifactId,
      input.version
    );
  }
}

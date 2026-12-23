import { Inject, Injectable } from '@nestjs/common';
import { err, ok, type Result } from 'neverthrow';

import {
  ARTIFACT_TYPE,
  GENERAL_ACCESS,
  type SharedHtmlArtifactVersion,
} from '@knowtis/shared-types';

import {
  NOTE_READ_REPOSITORY,
  type NoteReadRepository,
} from '../../../notes/domain';
import {
  ARTIFACT_READ_REPOSITORY,
  type ArtifactEntity,
  type ArtifactReadRepository,
} from '../../domain';
import { ArtifactErrors, type ArtifactDomainError } from '../../domain/errors';
import {
  HTML_ARTIFACT_REPOSITORY,
  type HtmlArtifactRepository,
} from '../../domain/ports/html-artifact.repository';

export type SharedNoteArtifact = ArtifactEntity & {
  current?: SharedHtmlArtifactVersion;
};

@Injectable()
export class GetSharedNoteArtifactsHandler {
  constructor(
    @Inject(NOTE_READ_REPOSITORY)
    private readonly noteReadRepo: NoteReadRepository,
    @Inject(ARTIFACT_READ_REPOSITORY)
    private readonly artifactReadRepo: ArtifactReadRepository,
    @Inject(HTML_ARTIFACT_REPOSITORY)
    private readonly htmlRepo: HtmlArtifactRepository
  ) {}

  async execute(
    token: string
  ): Promise<Result<SharedNoteArtifact[], ArtifactDomainError>> {
    const note = await this.noteReadRepo.findByShareToken(token);
    if (!note) {
      return err(ArtifactErrors.notFound(token));
    }

    if (note.generalAccess !== GENERAL_ACCESS.ANYONE_WITH_LINK) {
      return err(ArtifactErrors.notFound(token));
    }

    // Any reader can save an artifact on a note; only its owner may put a scripted page on its public link.
    const artifacts = (
      await this.artifactReadRepo.findBySourceNoteId(note.id)
    ).filter(
      ({ type, userId }) =>
        type !== ARTIFACT_TYPE.HTML || userId === note.ownerId
    );
    const currentById = await this.htmlRepo.findCurrentVersions(
      artifacts
        .filter(({ type }) => type === ARTIFACT_TYPE.HTML)
        .map(({ id }) => id)
    );

    return ok(
      artifacts.map((artifact) => {
        const current = currentById.get(artifact.id);
        return current
          ? {
              ...artifact,
              content: { currentVersion: current.version },
              current,
            }
          : artifact;
      })
    );
  }
}

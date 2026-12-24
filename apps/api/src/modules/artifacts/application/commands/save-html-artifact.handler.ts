import { Inject, Injectable, Logger } from '@nestjs/common';
import { err, ok, type Result } from 'neverthrow';

import { ARTIFACT_TYPE } from '@knowtis/shared-types';

import { GetNoteHandler } from '../../../notes/application/queries/get-note.handler';
import {
  ArtifactErrors,
  type ArtifactDomainError,
} from '../../domain/errors/artifact.errors';
import {
  ARTIFACT_READ_REPOSITORY,
  type ArtifactReadRepository,
} from '../../domain/ports/artifact.repository';
import {
  DRAFT_READER,
  type DraftReader,
} from '../../domain/ports/draft-reader';
import {
  HTML_ARTIFACT_REPOSITORY,
  type HtmlArtifactRepository,
  type SavedHtmlArtifact,
} from '../../domain/ports/html-artifact.repository';
import { validateHtmlArtifact } from '../services/html-artifact.validator';
import { loadOwnedArtifact } from '../services/load-owned-artifact';

/** A `noteId` starts a new artifact; an `artifactId` adds a version to one. */
export type SaveHtmlArtifactInput = {
  userId: string;
  conversationId: string;
  draftId: string;
} & ({ noteId: string } | { artifactId: string });

@Injectable()
export class SaveHtmlArtifactHandler {
  private readonly logger = new Logger(SaveHtmlArtifactHandler.name);

  constructor(
    @Inject(DRAFT_READER) private readonly draftReader: DraftReader,
    @Inject(ARTIFACT_READ_REPOSITORY)
    private readonly artifactRepository: ArtifactReadRepository,
    @Inject(HTML_ARTIFACT_REPOSITORY)
    private readonly htmlRepository: HtmlArtifactRepository,
    private readonly getNoteHandler: GetNoteHandler
  ) {}

  async execute(
    input: SaveHtmlArtifactInput
  ): Promise<Result<SavedHtmlArtifact, ArtifactDomainError>> {
    const { userId, conversationId, draftId } = input;

    const target = await this.resolveNoteId(input);
    if (target.isErr()) {
      return err(target.error);
    }

    const note = await this.getNoteHandler.execute({
      noteId: target.value,
      userId,
    });
    if (note.isErr()) {
      return err(ArtifactErrors.noteNotFound(target.value));
    }
    const noteId = note.value.id;

    const draft = await this.draftReader.findDraft(
      userId,
      conversationId,
      draftId
    );
    if (!draft || draft.noteId !== noteId) {
      return err(ArtifactErrors.draftNotFound(draftId));
    }

    const measure = validateHtmlArtifact(draft.html);
    if (measure.isErr()) {
      return err(ArtifactErrors.htmlRejected(measure.error.detail));
    }

    const version = {
      ...measure.value,
      html: draft.html,
      tainted: draft.tainted,
      model: draft.model,
      turnId: draft.turnId,
      conversationId,
    };
    const saved =
      'artifactId' in input
        ? await this.htmlRepository.addVersion(input.artifactId, version)
        : await this.htmlRepository.create(
            { userId, sourceNoteId: noteId, title: draft.title },
            version
          );

    if (saved.isOk()) {
      this.logger.log({
        event: 'artifacts.html.saved',
        ...saved.value,
        sizeBytes: version.sizeBytes,
        tainted: version.tainted,
      });
    }
    return saved;
  }

  private async resolveNoteId(
    input: SaveHtmlArtifactInput
  ): Promise<Result<string, ArtifactDomainError>> {
    if ('noteId' in input) {
      return ok(input.noteId);
    }
    const artifact = await loadOwnedArtifact(
      this.artifactRepository,
      input.artifactId,
      input.userId,
      ARTIFACT_TYPE.HTML
    );
    return artifact.map(({ sourceNoteId }) => sourceNoteId);
  }
}

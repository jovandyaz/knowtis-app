import { randomUUID } from 'node:crypto';

import { Inject, Injectable, Logger } from '@nestjs/common';
import { tool, type ToolSet } from 'ai';
import type { z } from 'zod';

import {
  FEATURE_FLAG_KEYS,
  type HtmlArtifactRejection,
} from '@knowtis/shared-types';

import { reasonOf } from '../../../../core/errors/reason-of';
import { validateHtmlArtifact } from '../../../artifacts/application/services/html-artifact.validator';
import { FeatureFlagsService } from '../../../feature-flags/feature-flags.service';
import { AgentErrors, type AgentDomainError } from '../../domain/agent-errors';
import { ARTIFACT_DRAFT_TOOL } from '../../domain/artifact-draft';
import {
  RETRIEVAL_PORT,
  type RetrievalPort,
} from '../../domain/ports/retrieval.port';
import type {
  AgentToolContext,
  AgentToolGroup,
  AgentToolPhase,
} from './agent-tool';
import {
  artifactDraftInputSchema,
  type ArtifactDraftRefusal,
  type ArtifactDraftResult,
} from './artifact-draft.schemas';
import {
  classifyNoteStoreFailure,
  wrapUpstreamFailure,
} from './tool-execution.error';

type ArtifactDraftInput = z.infer<typeof artifactDraftInputSchema>;

@Injectable()
export class ArtifactToolGroup implements AgentToolGroup {
  readonly name = 'artifact';
  private readonly logger = new Logger(ArtifactToolGroup.name);

  constructor(
    private readonly featureFlags: FeatureFlagsService,
    @Inject(RETRIEVAL_PORT) private readonly retrieval: RetrievalPort
  ) {}

  async availableIn(phase: AgentToolPhase): Promise<boolean> {
    return phase === 'full' && (await this.isSwitchedOn());
  }

  build(ctx: AgentToolContext): ToolSet {
    return {
      [ARTIFACT_DRAFT_TOOL]: tool({
        description:
          'Draft a self-contained HTML artifact (a chart, a visual explainer, a small simulator or drill) for one note. Does NOT save it: the user sees the draft and decides. Returns {draftId, sizeBytes, tainted}, or {error} saying what to fix before calling again with the whole document. One draft per reply.',
        inputSchema: artifactDraftInputSchema,
        execute: (input, { toolCallId }) => this.draft(ctx, input, toolCallId),
      }),
    };
  }

  private async isSwitchedOn(): Promise<boolean> {
    try {
      return await this.featureFlags.isEnabled(
        FEATURE_FLAG_KEYS.HTML_ARTIFACTS
      );
    } catch (error) {
      this.logger.warn({
        event: 'agent.artifact.flag_unavailable',
        error: reasonOf(error),
      });
      return false;
    }
  }

  private async draft(
    ctx: AgentToolContext,
    { noteId, html }: ArtifactDraftInput,
    toolCallId: string
  ): Promise<ArtifactDraftResult | ArtifactDraftRefusal> {
    const { userId } = ctx.execution.subject;
    const tainted = ctx.foreignContent.readForeignContent;
    const refuse = (
      { code, message }: AgentDomainError,
      rejection?: HtmlArtifactRejection
    ): ArtifactDraftRefusal => {
      this.logger.warn({
        event: 'agent.artifact.rejected',
        userId,
        noteId,
        toolCallId,
        code: rejection?.code ?? code,
        sizeBytes: Buffer.byteLength(html, 'utf8'),
        tainted,
      });
      return { error: message, ...(rejection && { rejection }) };
    };

    if (ctx.artifactDrafts.hasDraft) {
      return refuse(AgentErrors.artifactAlreadyDrafted());
    }
    const note = await wrapUpstreamFailure(
      () => this.retrieval.getBody(userId, noteId),
      classifyNoteStoreFailure
    );
    if (!note) {
      return refuse(AgentErrors.noteNotFound(noteId));
    }
    const measure = validateHtmlArtifact(html);
    if (measure.isErr()) {
      return refuse(AgentErrors.artifactRejected(measure.error), measure.error);
    }
    if (!ctx.artifactDrafts.claim()) {
      return refuse(AgentErrors.artifactAlreadyDrafted());
    }
    const draftId = randomUUID();
    const { sizeBytes } = measure.value;
    this.logger.log({
      event: 'agent.artifact.drafted',
      userId,
      noteId,
      toolCallId,
      draftId,
      sizeBytes,
      tainted,
    });
    return { draftId, sizeBytes, tainted };
  }
}

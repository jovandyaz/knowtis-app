import { estimateTokenCount, sanitizeContent } from '@jovandyaz/llm-router';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { err, ok, type Result } from 'neverthrow';
import type { ZodType } from 'zod';

import {
  AI_ACTION,
  type ArtifactContent,
  type GeneratedArtifactType,
} from '@knowtis/shared-types';

import type { AiExecutionContext } from '../../../ai/domain/execution-context/ai-execution-context';
import type { SupportedAIAction } from '../../../ai/domain/value-objects/ai-action.vo';
import {
  ArtifactErrors,
  type ArtifactDomainError,
} from '../../domain/errors/artifact.errors';
import { ArtifactGeneratedEvent } from '../../domain/events/artifact-generated.event';
import {
  ARTIFACT_WRITE_REPOSITORY,
  type ArtifactEntity,
  type ArtifactWriteRepository,
} from '../../domain/ports/artifact.repository';
import {
  flashcardDeckOutputSchema,
  mindMapOutputSchema,
  quizOutputSchema,
  summaryOutputSchema,
} from '../../domain/schemas/artifact-output.schemas';
import { AIGenerationPipeline } from '../services/ai-generation.pipeline';
import { NoteContentGuard } from '../services/note-content-guard';

interface GenerateArtifactInput {
  execution: AiExecutionContext;
  noteId: string;
  noteContent: string;
  noteTitle: string;
  type: GeneratedArtifactType;
}

const ACTION_MAP: Record<GeneratedArtifactType, SupportedAIAction> = {
  flashcard_deck: AI_ACTION.GENERATE_FLASHCARDS,
  quiz: AI_ACTION.GENERATE_QUIZ,
  summary: AI_ACTION.GENERATE_SUMMARY,
  mind_map: AI_ACTION.GENERATE_MIND_MAP,
};

const SCHEMA_MAP = {
  flashcard_deck: flashcardDeckOutputSchema,
  quiz: quizOutputSchema,
  summary: summaryOutputSchema,
  mind_map: mindMapOutputSchema,
} as const;

const TITLE_PREFIX_MAP: Record<GeneratedArtifactType, string> = {
  flashcard_deck: 'Flashcards',
  quiz: 'Quiz',
  summary: 'Summary',
  mind_map: 'Mind Map',
};

const MAX_CONTENT_CHARS = 48_000;

@Injectable()
export class GenerateArtifactHandler {
  private readonly logger = new Logger(GenerateArtifactHandler.name);

  constructor(
    @Inject(ARTIFACT_WRITE_REPOSITORY)
    private readonly repository: ArtifactWriteRepository,
    private readonly pipeline: AIGenerationPipeline,
    private readonly contentGuard: NoteContentGuard,
    private readonly eventEmitter: EventEmitter2
  ) {}

  async execute(
    input: GenerateArtifactInput
  ): Promise<Result<ArtifactEntity, ArtifactDomainError>> {
    const sanitizedContent = sanitizeContent(input.noteContent);

    if (!sanitizedContent) {
      return err(ArtifactErrors.emptyContent());
    }

    if (sanitizedContent.length > MAX_CONTENT_CHARS) {
      return err(ArtifactErrors.contentTooLarge(MAX_CONTENT_CHARS));
    }

    const action = ACTION_MAP[input.type];
    const schema = SCHEMA_MAP[input.type];

    const genResult = await this.pipeline.execute({
      execution: input.execution,
      action,
      prompt: sanitizedContent,
      schema: schema as ZodType,
      estimatedTokens: estimateTokenCount(sanitizedContent),
      logContext: { noteId: input.noteId, type: input.type },
      screen: () => this.screenNote(sanitizedContent, input),
    });

    if (genResult.isErr()) {
      return err(genResult.error);
    }

    const title = `${TITLE_PREFIX_MAP[input.type]}: ${input.noteTitle}`;
    const { userId } = input.execution.subject;

    const createResult = await this.repository.create({
      type: input.type,
      userId,
      sourceNoteId: input.noteId,
      title,
      content: genResult.value.object as ArtifactContent,
    });

    if (createResult.isErr()) {
      return err(createResult.error);
    }

    this.eventEmitter.emit(
      ArtifactGeneratedEvent.EVENT_NAME,
      new ArtifactGeneratedEvent(createResult.value.id, userId, input.type)
    );

    return ok(createResult.value);
  }

  private async screenNote(
    content: string,
    input: GenerateArtifactInput
  ): Promise<ArtifactDomainError | null> {
    const screening = await this.contentGuard.screen(content, input.execution);
    if (!screening.safe) {
      this.logger.warn({
        event: 'artifacts.generate.injection_blocked',
        noteId: input.noteId,
        type: input.type,
        score: screening.score,
        reason: screening.reason,
      });
      return ArtifactErrors.promptInjectionDetected();
    }
    if (screening.classified > 0) {
      this.logger.log({
        event: 'artifacts.generate.injection_cleared',
        noteId: input.noteId,
        score: screening.score,
        classified: screening.classified,
      });
    }
    return null;
  }
}

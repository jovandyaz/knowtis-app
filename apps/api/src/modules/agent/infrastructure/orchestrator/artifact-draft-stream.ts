import { parsePartialJson, type TextStreamPart, type ToolSet } from 'ai';
import { z } from 'zod';

import {
  ARTIFACT_DRAFT_STATUS,
  type AgentArtifactDraft,
} from '@knowtis/shared-types';

import { ARTIFACT_DRAFT_TOOL } from '../../domain/artifact-draft';
import {
  artifactDraftInputSchema,
  artifactDraftRefusalSchema,
  artifactDraftResultSchema,
} from '../tools/artifact-draft.schemas';
import { ToolExecutionError } from '../tools/tool-execution.error';
import { FINISH_REASON_LENGTH } from './stream-health';

const MIN_UPDATE_INTERVAL_MS = 250;
const MIN_UPDATE_INPUT_BYTES = 1024;
const DRAFT_FAILED = 'The draft could not be created.';
const DRAFT_INVALID = 'The draft did not match what the tool accepts.';

const WHOLE_TITLE_OR_FIRST_HTML_CHARACTER =
  /"title"\s*:\s*"(?:[^"\\]|\\.)+"|"html"\s*:\s*"(?:[^"\\]|\\(?:[^u]|u[\da-fA-F]{4}))/;

const draftContentSchema = z
  .object({
    title: z.string().nullable().catch(null),
    html: z.string().catch(''),
  })
  .catch({ title: null, html: '' });

type DraftContent = z.infer<typeof draftContentSchema>;

interface DraftCall {
  rawInput: string;
  rawBytes: number;
  lastRead?: { at: number; rawBytes: number };
  input?: unknown;
  invalid?: boolean;
  outcome?: { output: unknown } | { error: unknown };
}

export type DraftStreamPart = TextStreamPart<ToolSet>;

export interface EndedStep {
  /** Whether the step's messages are kept: a draft of a step that is not kept cannot be saved. */
  readonly completed: boolean;
  readonly finishReason: string | null;
}

/**
 * Follows the HTML drafts of one model call. Call ids are only unique within a call, so each call
 * gets its own instance.
 */
export class ArtifactDraftStream {
  private readonly calls = new Map<string, DraftCall>();

  constructor(private readonly tainted: boolean) {}

  /** Records `part` and answers the draft written so far when enough of it is new. */
  async follow(part: DraftStreamPart): Promise<AgentArtifactDraft | undefined> {
    switch (part.type) {
      case 'tool-input-start':
        if (part.toolName === ARTIFACT_DRAFT_TOOL) {
          this.calls.set(part.id, { rawInput: '', rawBytes: 0 });
        }
        return undefined;
      case 'tool-input-delta': {
        const call = this.calls.get(part.id);
        return call && this.advance(part.id, call, part.delta);
      }
      case 'tool-call':
        if (part.toolName === ARTIFACT_DRAFT_TOOL) {
          const call = this.callOf(part.toolCallId);
          call.input = part.input;
          call.invalid = part.invalid === true;
        }
        return undefined;
      case 'tool-result':
        if (part.toolName === ARTIFACT_DRAFT_TOOL) {
          this.callOf(part.toolCallId).outcome = { output: part.output };
        }
        return undefined;
      case 'tool-error':
        if (part.toolName === ARTIFACT_DRAFT_TOOL) {
          this.callOf(part.toolCallId).outcome = { error: part.error };
        }
        return undefined;
      default:
        return undefined;
    }
  }

  /** The last word on every draft of the call, one each. */
  settle(step: EndedStep): Promise<AgentArtifactDraft[]> {
    return Promise.all(
      [...this.calls].map(([toolCallId, call]) =>
        this.settled(toolCallId, call, step)
      )
    );
  }

  private callOf(toolCallId: string): DraftCall {
    const known = this.calls.get(toolCallId);
    if (known) {
      return known;
    }
    const call: DraftCall = { rawInput: '', rawBytes: 0 };
    this.calls.set(toolCallId, call);
    return call;
  }

  private async advance(
    toolCallId: string,
    call: DraftCall,
    delta: string
  ): Promise<AgentArtifactDraft | undefined> {
    call.rawInput += delta;
    call.rawBytes += Buffer.byteLength(delta, 'utf8');
    const now = Date.now();
    if (!isDue(call, now)) {
      return undefined;
    }
    call.lastRead = { at: now, rawBytes: call.rawBytes };
    const { value } = await parsePartialJson(call.rawInput);
    const content = draftContentSchema.parse(value);
    if (content.title === null && !content.html) {
      return undefined;
    }
    return {
      status: ARTIFACT_DRAFT_STATUS.STREAMING,
      toolCallId,
      ...content,
      tainted: this.tainted,
    };
  }

  private async settled(
    toolCallId: string,
    call: DraftCall,
    step: EndedStep
  ): Promise<AgentArtifactDraft> {
    const { content, truncated } = await writtenBy(call, step);
    const draft = { toolCallId, ...content, tainted: this.tainted };
    const incomplete = { ...draft, status: ARTIFACT_DRAFT_STATUS.INCOMPLETE };
    const { outcome } = call;
    if (!step.completed || !outcome || (call.invalid && truncated)) {
      return incomplete;
    }
    if ('error' in outcome) {
      return {
        ...draft,
        status: ARTIFACT_DRAFT_STATUS.REJECTED,
        message: call.invalid ? DRAFT_INVALID : failureMessage(outcome.error),
      };
    }
    const refusal = artifactDraftRefusalSchema.safeParse(outcome.output);
    if (refusal.success) {
      const { error: message, rejection } = refusal.data;
      return {
        ...draft,
        status: ARTIFACT_DRAFT_STATUS.REJECTED,
        message,
        ...(rejection && { rejection }),
      };
    }
    const accepted = artifactDraftInputSchema.safeParse(call.input);
    const result = artifactDraftResultSchema.safeParse(outcome.output);
    if (!accepted.success || !result.success) {
      return incomplete;
    }
    return {
      ...draft,
      ...result.data,
      status: ARTIFACT_DRAFT_STATUS.READY,
      noteId: accepted.data.noteId,
    };
  }
}

function isDue(call: DraftCall, now: number): boolean {
  const { lastRead } = call;
  return lastRead
    ? now - lastRead.at >= MIN_UPDATE_INTERVAL_MS &&
        call.rawBytes - lastRead.rawBytes >= MIN_UPDATE_INPUT_BYTES
    : WHOLE_TITLE_OR_FIRST_HTML_CHARACTER.test(call.rawInput);
}

// A provider may close a cut input as if it were whole, or replace it with an empty
// object, so what was streamed decides before what the call says it holds.
async function writtenBy(
  { rawInput, input, invalid }: DraftCall,
  { finishReason }: EndedStep
): Promise<{ content: DraftContent; truncated: boolean }> {
  if (invalid === false) {
    return { content: draftContentSchema.parse(input), truncated: false };
  }
  const raw = rawInput || (typeof input === 'string' ? input : undefined);
  const { value, state } = await parsePartialJson(raw);
  return {
    content: draftContentSchema.parse(value ?? input),
    truncated:
      finishReason === FINISH_REASON_LENGTH || state === 'repaired-parse',
  };
}

function failureMessage(error: unknown): string {
  return error instanceof ToolExecutionError ? error.message : DRAFT_FAILED;
}

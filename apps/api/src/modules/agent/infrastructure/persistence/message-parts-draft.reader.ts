import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, gt, isNotNull, lt, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import {
  conversationMessages,
  conversations,
  DATABASE_CONNECTION,
  type Database,
} from '../../../../database';
import type {
  DraftReader,
  HtmlDraft,
} from '../../../artifacts/domain/ports/draft-reader';
import type { AgentMessagePart } from '../../domain/agent-message';
import { ARTIFACT_DRAFT_TOOL } from '../../domain/artifact-draft';
import {
  artifactDraftInputSchema,
  artifactDraftResultSchema,
} from '../tools/artifact-draft.schemas';
import { persistedPartsSchema } from './persisted-parts.schema';

const resultRow = alias(conversationMessages, 'result_row');
const callRow = alias(conversationMessages, 'call_row');
const closingRow = alias(conversationMessages, 'closing_row');

const DRAFT_RESULT_PATH =
  '$.parts[*] ? (@.type == "tool-result" && @.toolName == $tool && @.output.draftId == $draft)';

/** Finds a copilot draft in the messages that hold it: the call has the HTML and its result has the id and the taint. */
@Injectable()
export class MessagePartsDraftReader implements DraftReader {
  constructor(@Inject(DATABASE_CONNECTION) private readonly db: Database) {}

  async findDraft(
    userId: string,
    conversationId: string,
    requestedId: string
  ): Promise<HtmlDraft | null> {
    const draftId = requestedId.toLowerCase();
    const resultPattern = JSON.stringify({
      parts: [
        {
          type: 'tool-result',
          toolName: ARTIFACT_DRAFT_TOOL,
          output: { draftId },
        },
      ],
    });
    const toolCallId = sql`jsonb_path_query_first(${resultRow.parts}, ${DRAFT_RESULT_PATH}::jsonpath, jsonb_build_object('tool', ${ARTIFACT_DRAFT_TOOL}::text, 'draft', ${draftId}::text)) -> 'toolCallId'`;
    // Providers may reuse a call id, so only the nearest call before the result is the one it answers.
    const call = this.db
      .select({ parts: callRow.parts })
      .from(callRow)
      .where(
        and(
          eq(callRow.conversationId, resultRow.conversationId),
          eq(callRow.role, 'assistant'),
          sql`${callRow.turnId} IS NOT DISTINCT FROM ${resultRow.turnId}`,
          lt(callRow.seq, resultRow.seq),
          sql`${callRow.parts} @> jsonb_build_object('parts', jsonb_build_array(jsonb_build_object('type', 'tool-call', 'toolName', ${ARTIFACT_DRAFT_TOOL}::text, 'toolCallId', ${toolCallId})))`
        )
      )
      .orderBy(desc(callRow.seq))
      .limit(1)
      .as('call');
    const closing = this.db
      .select({ model: closingRow.model })
      .from(closingRow)
      .where(
        and(
          eq(closingRow.conversationId, resultRow.conversationId),
          eq(closingRow.role, 'assistant'),
          sql`${closingRow.turnId} IS NOT DISTINCT FROM ${resultRow.turnId}`,
          gt(closingRow.seq, resultRow.seq),
          isNotNull(closingRow.stopReason)
        )
      )
      .orderBy(asc(closingRow.seq))
      .limit(1)
      .as('closing');

    const [found] = await this.db
      .select({
        turnId: resultRow.turnId,
        resultParts: resultRow.parts,
        callParts: call.parts,
        model: closing.model,
      })
      .from(resultRow)
      .innerJoin(
        conversations,
        and(
          eq(conversations.id, resultRow.conversationId),
          eq(conversations.userId, userId)
        )
      )
      .innerJoinLateral(call, sql`true`)
      .leftJoinLateral(closing, sql`true`)
      .where(
        and(
          eq(resultRow.conversationId, conversationId),
          eq(resultRow.role, 'tool'),
          sql`${resultRow.parts} @> ${resultPattern}::jsonb`
        )
      )
      .limit(1);

    const draft = found && draftIn(found.resultParts, found.callParts, draftId);
    return draft
      ? { ...draft, model: found.model, turnId: found.turnId }
      : null;
  }
}

function draftIn(
  resultParts: unknown,
  callParts: unknown,
  draftId: string
): Omit<HtmlDraft, 'model' | 'turnId'> | null {
  for (const part of partsOf(resultParts)) {
    if (part.type !== 'tool-result') {
      continue;
    }
    const result = artifactDraftResultSchema.safeParse(part.output);
    if (result.data?.draftId !== draftId) {
      continue;
    }
    const input = artifactDraftInputSchema.safeParse(
      onlyInputOf(partsOf(callParts), part.toolCallId)
    );
    return input.success
      ? { ...input.data, tainted: result.data.tainted }
      : null;
  }
  return null;
}

// A repeated id answers nothing, because the result cannot say which call it belongs to.
function onlyInputOf(
  parts: readonly AgentMessagePart[],
  toolCallId: string
): unknown {
  const inputs = parts.flatMap((part) =>
    part.type === 'tool-call' &&
    part.toolName === ARTIFACT_DRAFT_TOOL &&
    part.toolCallId === toolCallId
      ? [part.input]
      : []
  );
  return inputs.length === 1 ? inputs[0] : undefined;
}

function partsOf(stored: unknown): readonly AgentMessagePart[] {
  return persistedPartsSchema.safeParse(stored).data?.parts ?? [];
}

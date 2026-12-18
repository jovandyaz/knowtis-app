import type { Logger } from '@nestjs/common';

import {
  isByokKeyFailedError,
  type MessageKind,
  type MessageStopReason,
  type RecalledMemory,
} from '@knowtis/shared-types';

import { reasonOf } from '../../../core/errors/reason-of';
import { AIErrors } from '../../ai/domain/errors/ai.errors';
import { ByokKeyFailedEvent } from '../../ai/domain/events/byok-key-failed.event';
import type { AiExecutionContext } from '../../ai/domain/execution-context/ai-execution-context';
import type { AgentSource, AgentTurnUsage } from '../domain/agent-event';
import type { AgentMessage } from '../domain/agent-message';
import type { ConversationRepository } from '../domain/ports/conversation.repository';
import { isUserCancel } from '../domain/turn-abort';
import { buildTurnRows } from '../domain/turn-transcript';

export interface PersistenceContext {
  readonly conversationId: string;
  readonly turnId: string;
  readonly userContent?: string;
  readonly userKind?: MessageKind;
}

/** The loop context a settlement reads; the loop also sets `reconciled` once it records the usage of a `done` or a proposal. */
export interface TurnSettlementContext {
  readonly execution: AiExecutionContext;
  readonly model: string;
  readonly memories: readonly RecalledMemory[];
  reconciled: boolean;
}

const FAILED_TURN_STOP = {
  ERROR: 'error',
  ABORTED: 'aborted',
} as const satisfies Record<string, MessageStopReason>;

type FailedTurnStop = (typeof FAILED_TURN_STOP)[keyof typeof FAILED_TURN_STOP];

interface ClientError {
  readonly code: string;
  readonly message: string;
}

interface TurnSettlementOptions {
  readonly ctx: TurnSettlementContext;
  readonly persistence: PersistenceContext | undefined;
  readonly continuation: boolean;
  readonly signal: AbortSignal | undefined;
  readonly conversations: Pick<ConversationRepository, 'appendTurn'>;
  readonly logger: Logger;
  readonly recordUsageSafe: (usage: AgentTurnUsage) => Promise<void>;
  readonly refundQuota: () => Promise<void>;
  readonly announce: (event: ByokKeyFailedEvent) => void;
  readonly callbacks: {
    readonly onError: (error: ClientError) => void;
    readonly onTurnDiscarded?: () => void;
  };
}

/**
 * One admitted turn's bookkeeping: it collects what the model streamed, stores the
 * turn at most once, and settles every exit but `done` and a proposal: it records or
 * releases the usage and refunds the message unless it was answered or, on an abort, cancelled.
 */
export class TurnSettlement {
  private readonly turnMessages: AgentMessage[] = [];
  private assistantText = '';
  private answered = false;
  private persisted = false;
  private stored = false;

  constructor(private readonly options: TurnSettlementOptions) {}

  addStep(messages: readonly AgentMessage[]): void {
    this.turnMessages.push(...messages);
  }

  addText(text: string): void {
    this.assistantText += text;
    this.answered ||= text.length > 0;
  }

  /** Stores the turn at most once and resolves to whether it is stored. */
  async persistOnce(
    sources: readonly AgentSource[],
    stopReason: MessageStopReason,
    servedModel?: string
  ): Promise<boolean> {
    const { persistence } = this.options;
    if (!persistence || this.persisted) {
      return this.stored;
    }
    this.persisted = true;
    this.stored = await this.persistTurn(
      persistence,
      sources,
      stopReason,
      servedModel
    );
    return this.stored;
  }

  async refused(error: ClientError): Promise<void> {
    await this.options.recordUsageSafe(this.noUsage());
    await this.options.refundQuota();
    this.options.callbacks.onError(error);
  }

  async abortedBeforeStart(): Promise<void> {
    await this.options.recordUsageSafe(this.noUsage());
    if (!isUserCancel(this.options.signal)) {
      await this.options.refundQuota();
    }
  }

  async errored(
    error: ClientError,
    usage: AgentTurnUsage | undefined
  ): Promise<void> {
    await this.reconcile(usage ?? this.noUsage());
    await this.persistFailedTurn(FAILED_TURN_STOP.ERROR);
    await this.refundUnanswered();
    const { execution } = this.options.ctx;
    if (isByokKeyFailedError(error) && execution.billing.kind === 'byok') {
      this.options.announce(
        new ByokKeyFailedEvent(
          execution.subject.userId,
          execution.billing.provider,
          error.kind
        )
      );
    }
    this.options.callbacks.onError(error);
  }

  async aborted(usage: AgentTurnUsage): Promise<void> {
    await this.reconcile(usage);
    await this.persistFailedTurn(FAILED_TURN_STOP.ABORTED);
    await this.refundUnlessCancelled();
  }

  async endedWithoutTerminal(): Promise<void> {
    this.options.logger.error({
      event: 'agent.turn.no_terminal',
      userId: this.options.ctx.execution.subject.userId,
    });
    await this.releaseUnrecorded();
    await this.persistFailedTurn(FAILED_TURN_STOP.ERROR);
    await this.refundUnanswered();
    this.options.callbacks.onError(
      AIErrors.providerError('Agent turn ended without a terminal event')
    );
  }

  async threw(error: unknown): Promise<void> {
    const { signal } = this.options;
    await this.persistFailedTurn(
      signal?.aborted ? FAILED_TURN_STOP.ABORTED : FAILED_TURN_STOP.ERROR
    );
    if (signal?.aborted) {
      await this.releaseUnrecorded();
      await this.refundUnlessCancelled();
      return;
    }
    this.options.logger.error({
      event: 'agent.turn.unexpected_error',
      userId: this.options.ctx.execution.subject.userId,
      error: reasonOf(error),
    });
    await this.releaseUnrecorded();
    await this.refundUnanswered();
    this.options.callbacks.onError(AIErrors.providerError('Agent turn failed'));
  }

  private async reconcile(usage: AgentTurnUsage): Promise<void> {
    await this.options.recordUsageSafe(usage);
    this.options.ctx.reconciled = true;
  }

  private async releaseUnrecorded(): Promise<void> {
    if (!this.options.ctx.reconciled) {
      await this.options.recordUsageSafe(this.noUsage());
    }
  }

  private async refundUnanswered(): Promise<void> {
    if (!this.answered) {
      await this.options.refundQuota();
    }
  }

  private async refundUnlessCancelled(): Promise<void> {
    if (!this.answered && !isUserCancel(this.options.signal)) {
      await this.options.refundQuota();
    }
  }

  private async persistFailedTurn(stopReason: FailedTurnStop): Promise<void> {
    if (!this.persisted && this.options.continuation && !this.answered) {
      this.persisted = true;
      this.options.callbacks.onTurnDiscarded?.();
      return;
    }
    await this.persistOnce([], stopReason);
  }

  private async persistTurn(
    persistence: PersistenceContext,
    sources: readonly AgentSource[],
    stopReason: MessageStopReason,
    servedModel?: string
  ): Promise<boolean> {
    const messages = buildTurnRows({
      userContent: persistence.userContent,
      ...(persistence.userKind ? { userKind: persistence.userKind } : {}),
      turnMessages: this.turnMessages,
      assistantText: this.assistantText,
      usedMemoryIds: this.options.ctx.memories.map((memory) => memory.id),
      sources,
      stopReason,
      ...(servedModel ? { model: servedModel } : {}),
    });
    if (messages.length === 0) {
      return false;
    }
    try {
      const persisted = await this.options.conversations.appendTurn({
        conversationId: persistence.conversationId,
        turnId: persistence.turnId,
        messages,
      });
      if (!persisted) {
        return false;
      }
      this.options.logger.log({
        event: 'agent.conversation.persisted',
        conversationId: persistence.conversationId,
        turnId: persistence.turnId,
        rows: messages.length,
        toolRows: messages.filter((m) => m.role === 'tool').length,
        stopReason,
      });
      return true;
    } catch (error) {
      this.options.logger.error({
        event: 'agent.conversation.persist_failed',
        conversationId: persistence.conversationId,
        error: reasonOf(error),
      });
      return false;
    }
  }

  private noUsage(): AgentTurnUsage {
    return { inputTokens: 0, outputTokens: 0, model: this.options.ctx.model };
  }
}

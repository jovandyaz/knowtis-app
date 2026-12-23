import {
  cooldownKeyOf,
  isAbortError,
  isOverloadedError,
  providerOf,
  type ProviderCooldown,
} from '@jovandyaz/llm-router';
import {
  pruneMessages,
  type LanguageModelUsage,
  type ModelMessage,
  type TelemetryOptions,
  type ToolSet,
} from 'ai';

import {
  AGENT_STOP_REASON,
  isByokProvider,
  type AgentStopReason,
} from '@knowtis/shared-types';

import { AIErrors } from '../../../ai/domain/errors/ai.errors';
import { classifyByokKeyFailure } from '../../../ai/infrastructure/providers/byok-key-failure';
import { ProviderRegistryFactory } from '../../../ai/infrastructure/providers/provider-registry.factory';
import { honoursToolChoiceNone } from '../../../ai/infrastructure/providers/tool-choice-none';
import type { TraceIdentityAttrs } from '../../../ai/infrastructure/providers/trace-identity';
import { turnProviderOptions } from '../../../ai/infrastructure/providers/turn-provider-options';
import type { AgentEvent, AgentSource } from '../../domain/agent-event';
import type { AgentMessage } from '../../domain/agent-message';
import { readsForeignContent } from '../../domain/memory-taint';
import type { AgentRunInput } from '../../domain/ports/agent-orchestrator.port';
import {
  SYNTHESIS_REQUEST,
  SYNTHESIS_REQUEST_TOKENS,
} from '../../domain/synthesis-request';
import { fromResponseMessages } from './message-mapper';
import { ProposalCollector } from './proposal-collector';
import {
  closingSynthesisCap,
  costRunsOut,
  nextInputTokens,
  segmentEndAfterToolStep,
  tokensRunOut,
  type SegmentEnd,
  type SegmentState,
} from './segment-close';
import {
  errorEvent,
  errorMessage,
  runStepCall,
  STEP_CALL_KIND,
  toError,
  type TurnState,
} from './step-call';
import type { StepLogger } from './step-logger';
import {
  AGENT_TURN_OUTCOME,
  emitTurnHealth,
  type StreamHealth,
} from './stream-health';
import { toToolFreeTranscript } from './tool-free-transcript';
import {
  accumulateTurnUsage,
  bestEffortUsage,
  cachedInputTokensOf,
  callCostUsd,
  hasCompleteUsage,
  turnUsageEvent,
  type StepUsageAccumulator,
  type TurnSpend,
} from './turn-usage';
import { WebSourceCollector } from './web-source.collector';

const MAX_STEP_ATTEMPTS = 2;

const FINISH_REASON_LENGTH = 'length';
const FINISH_REASON_TOOL_CALLS = 'tool-calls';
const FINISH_REASON_CONTENT_FILTER = 'content-filter';

class AgentStallError extends Error {
  constructor(stallMs: number) {
    super(`No stream activity for ${stallMs}ms`);
    this.name = 'AgentStallError';
  }
}

const TOOL_MARKUP_LEAK_REASON = 'reply leaked raw tool-call markup';

type StepRetryReason = 'ttft' | 'transient';

function logRetry(
  logger: StepLogger,
  userId: string,
  model: string,
  attempt: number,
  reason: StepRetryReason
): void {
  logger.warn({
    event: 'agent.turn.retry',
    userId,
    model,
    attempt,
    reason,
  });
}

// Not counted by parts: a call that fails inside its stream still sends the parts
// that open and close the step, and the SDK never runs the tools it called.
// Thinking does not count, as the client treats it as ephemeral.
function safeToRerun(health: StreamHealth): boolean {
  return health.textDeltas === 0 && health.toolsRan === 0;
}

function canRetrySilentStep(health: StreamHealth, attempt: number): boolean {
  return health.parts === 0 && attempt + 1 < MAX_STEP_ATTEMPTS;
}

// A BYOK turn must never bill another key, so a 429/503 gets one more shot on
// the same key and model instead of failing over. Only before any answer
// text, so nothing the client keeps is duplicated. No backoff here: the retried
// step re-enters streamText, whose maxRetries backs off exponentially within
// each call.
function canRetryTransientStep(
  health: StreamHealth,
  attempt: number,
  cause: unknown,
  byok: boolean
): boolean {
  return (
    byok &&
    safeToRerun(health) &&
    attempt + 1 < MAX_STEP_ATTEMPTS &&
    isOverloadedError(cause) &&
    !isAbortError(cause)
  );
}

function eligibleForStepFailover(
  nothingStreamed: boolean,
  completedSteps: number,
  byok: boolean,
  failoverCandidates: readonly string[]
): boolean {
  return (
    completedSteps > 0 &&
    nothingStreamed &&
    !byok &&
    failoverCandidates.length > 0
  );
}

function stallOutcome(
  input: AgentRunInput,
  model: string,
  stepUsage: StepUsageAccumulator,
  progressed: boolean,
  throwOnFreshFailure: boolean,
  stallMs: number,
  logger: StepLogger
): AgentEvent {
  const { userId } = input.execution.subject;
  logger.warn({
    event: 'agent.turn.stall',
    userId,
    model,
    stallMs,
  });
  if (throwOnFreshFailure && !progressed) {
    throw new AgentStallError(stallMs);
  }
  return errorEvent(
    AIErrors.timeout('Agent turn stalled'),
    bestEffortUsage(model, stepUsage)
  );
}

export interface AgentStepLoopParams {
  readonly logger: StepLogger;
  readonly providerRegistry: ProviderRegistryFactory;
  readonly input: AgentRunInput;
  readonly model: string;
  readonly abortSignal: AbortSignal;
  readonly timeoutSignal: AbortSignal;
  readonly throwOnFreshFailure: boolean;
  readonly stepFailoverCandidates: readonly string[];
  readonly onModelSettled?: ((model: string) => void) | undefined;
  readonly cooldown: ProviderCooldown;
  readonly instructions: string;
  readonly tools: ToolSet;
  readonly telemetry: TelemetryOptions;
  readonly traceIdentity: TraceIdentityAttrs;
  readonly initialMessages: ModelMessage[];
  readonly budgets: {
    readonly stallMs: number;
    readonly ttftMs: number;
    readonly maxOutputTokens: number;
    readonly maxRetries: number;
    readonly maxMs: number;
    readonly maxTurnTokens: number;
    readonly maxTurnCostUsd: number;
    readonly synthesisReserveTokens: number;
    readonly synthesisReserveMs: number;
    readonly deadlineAt: number;
  };
  readonly spend: TurnSpend;
  readonly sources: Map<string, AgentSource>;
  readonly proposals: ProposalCollector;
  readonly webSources: WebSourceCollector;
}

/**
 * Runs a turn as one streamText call per step, threading each call's messages
 * into history; a first-call stall throws, a dead continuation fails over.
 */
export async function* runAgentStepLoop(
  params: AgentStepLoopParams
): AsyncGenerator<AgentEvent> {
  const { input, logger, spend } = params;
  const { turnUsage } = spend;
  const { userId } = input.execution.subject;
  const { stallMs } = params.budgets;
  const byok = Boolean(input.byokApiKey);
  // A BYOK turn never fails over, so this is the provider of every attempt.
  const keyProvider = providerOf(params.model);
  const byokProvider = byok && isByokProvider(keyProvider) ? keyProvider : null;

  const optionsFor = async (model: string) => {
    const effort = await input.effortFor?.(model);
    const routing = {
      model,
      providerOrder: input.openrouterProviderOrder,
      ignoredProviders: input.openrouterIgnoredProviders,
    };
    return {
      step: turnProviderOptions({ ...routing, reasoningEffort: effort?.step }),
      withoutTools: turnProviderOptions({
        ...routing,
        reasoningEffort: effort?.toolFree,
      }),
    };
  };

  let currentModel = params.model;
  let providerOptions = await optionsFor(currentModel);
  const modelsUsed: string[] = [currentModel];
  const failoverCandidates = [...params.stepFailoverCandidates];

  let history: ModelMessage[] = [...params.initialMessages];
  const readBeforeThisStep: AgentMessage[] = [...input.messages];
  const turn: TurnState = {
    progressed: false,
    textDeltas: 0,
    stepUsage: spend.stepUsage,
    sources: params.sources,
  };
  let completedSteps = 0;
  let segmentEnd: SegmentEnd | null = null;
  let nextCallInputTokens = 0;
  let synthesisMaxOutputTokens = params.budgets.maxOutputTokens;
  let unreportedLeakTokens = 0;

  const segmentStateOn = (
    model: string,
    steps: number,
    cachedInputTokens: number
  ): SegmentState => ({
    completedSteps: steps,
    maxSteps: input.maxSteps,
    spentTurnTokens:
      turnUsage.inputTokens + turnUsage.outputTokens + unreportedLeakTokens,
    nextInputTokens: nextCallInputTokens,
    synthesisRequestTokens: SYNTHESIS_REQUEST_TOKENS,
    maxTurnTokens: params.budgets.maxTurnTokens,
    reserveTokens: params.budgets.synthesisReserveTokens,
    now: Date.now(),
    deadlineAt: params.budgets.deadlineAt,
    reserveMs: params.budgets.synthesisReserveMs,
    spentTurnCostUsd: spend.costUsd,
    maxTurnCostUsd: params.budgets.maxTurnCostUsd,
    model,
    pricing: input.pricingFor(model),
    cachedInputTokens,
  });

  const logSegmentClosed = (
    state: SegmentState,
    reason: SegmentEnd,
    maxOutputTokens: number
  ) => {
    logger.log({
      event: 'agent.turn.segment_closed',
      userId,
      model: state.model,
      reason,
      overCostBudget: costRunsOut(state),
      completedSteps: state.completedSteps,
      spentTurnTokens: state.spentTurnTokens,
      spentTurnCostUsd: state.spentTurnCostUsd,
      maxTurnCostUsd: state.maxTurnCostUsd,
      maxOutputTokens,
    });
  };

  // What was reserved on the failed model does not hold at a rescue's prices: it
  // closes the segment when it cannot afford another tool step, and is passed
  // over when it cannot afford the synthesis either.
  const takeAffordableRescue = (): string | undefined => {
    for (;;) {
      const candidate = failoverCandidates.shift();
      if (candidate === undefined) {
        return undefined;
      }
      const state = segmentStateOn(candidate, completedSteps, 0);
      if (segmentEnd === null && !tokensRunOut(state) && !costRunsOut(state)) {
        return candidate;
      }
      const cap = closingSynthesisCap(state, params.budgets.maxOutputTokens);
      if (cap > 0) {
        if (segmentEnd === null) {
          segmentEnd = AGENT_STOP_REASON.TOKEN_BUDGET;
          logSegmentClosed(state, segmentEnd, cap);
        }
        synthesisMaxOutputTokens = cap;
        return candidate;
      }
      logger.warn({
        event: 'agent.turn.rescue_unaffordable',
        userId,
        model: candidate,
        spentTurnTokens: state.spentTurnTokens,
        spentTurnCostUsd: state.spentTurnCostUsd,
        nextInputTokens: state.nextInputTokens,
        maxTurnTokens: state.maxTurnTokens,
        maxTurnCostUsd: state.maxTurnCostUsd,
      });
    }
  };

  const warnIfUsageIncomplete = (usage: LanguageModelUsage | undefined) => {
    if (!usage || !hasCompleteUsage(usage)) {
      logger.warn({
        event: 'agent.turn.usage_incomplete',
        userId,
        model: currentModel,
        inputTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
      });
    }
  };

  const failOverTo = async (nextModel: string, reason: string) => {
    params.cooldown.recordFailure(cooldownKeyOf(currentModel));
    logger.warn({
      event: 'ai.chain.step_failed',
      model: currentModel,
      provider: providerOf(currentModel),
      nextModel,
      atStep: completedSteps,
      reason,
    });
    currentModel = nextModel;
    params.onModelSettled?.(currentModel);
    providerOptions = await optionsFor(currentModel);
    modelsUsed.push(currentModel);
    history = pruneMessages({ messages: history, reasoning: 'all' });
  };

  while (completedSteps < input.maxSteps) {
    let advanceToNextStep = false;
    let failedOver = false;

    stepAttempts: for (
      let attempt = 0;
      attempt < MAX_STEP_ATTEMPTS;
      attempt++
    ) {
      const synthesizing = segmentEnd !== null;
      const toolFree = synthesizing || completedSteps + 1 === input.maxSteps;
      const withoutTools = toolFree && !honoursToolChoiceNone(currentModel);
      const result = yield* runStepCall({
        logger,
        input,
        model: currentModel,
        providerRegistry: params.providerRegistry,
        abortSignal: params.abortSignal,
        timeoutSignal: params.timeoutSignal,
        instructions: params.instructions,
        cache: !withoutTools,
        tools: withoutTools ? {} : params.tools,
        ...(toolFree ? { toolChoice: 'none' as const } : {}),
        failOnToolMarkup: toolFree,
        telemetry: params.telemetry,
        traceIdentity: params.traceIdentity,
        providerOptions: withoutTools
          ? providerOptions.withoutTools
          : providerOptions.step,
        history: withoutTools ? toToolFreeTranscript(history) : history,
        ...(synthesizing
          ? { trailingMessage: { role: 'user', content: SYNTHESIS_REQUEST } }
          : {}),
        budgets: synthesizing
          ? { ...params.budgets, maxOutputTokens: synthesisMaxOutputTokens }
          : params.budgets,
        turn,
      });

      switch (result.kind) {
        case STEP_CALL_KIND.INTERRUPTED: {
          emitTurnHealth(
            logger,
            userId,
            currentModel,
            result.health,
            input.signal?.aborted
              ? AGENT_TURN_OUTCOME.ABORTED
              : AGENT_TURN_OUTCOME.TIMEOUT,
            result.callStartedAt,
            modelsUsed
          );
          yield result.event;
          return;
        }
        case STEP_CALL_KIND.STALLED: {
          emitTurnHealth(
            logger,
            userId,
            currentModel,
            result.health,
            AGENT_TURN_OUTCOME.STALL,
            result.callStartedAt,
            modelsUsed
          );
          if (canRetrySilentStep(result.health, attempt)) {
            logRetry(logger, userId, currentModel, attempt + 1, 'ttft');
            continue;
          }
          const nextModel = eligibleForStepFailover(
            result.health.parts === 0,
            completedSteps,
            byok,
            failoverCandidates
          )
            ? takeAffordableRescue()
            : undefined;
          if (nextModel !== undefined) {
            await failOverTo(nextModel, 'continuation stall');
            failedOver = true;
            break stepAttempts;
          }
          yield stallOutcome(
            input,
            currentModel,
            turn.stepUsage,
            turn.progressed,
            params.throwOnFreshFailure,
            stallMs,
            logger
          );
          return;
        }
        case STEP_CALL_KIND.ERRORED: {
          const { cause, fromStream } = result;
          if (result.usage) {
            accumulateTurnUsage(turnUsage, result.usage);
            spend.costUsd += callCostUsd(
              currentModel,
              input.pricingFor(currentModel),
              result.usage
            );
          }
          if (result.usage || result.health.parts > 0) {
            warnIfUsageIncomplete(result.usage);
          }
          const keyFailure =
            byokProvider === null
              ? null
              : classifyByokKeyFailure(cause, byokProvider);
          if (
            keyFailure === null &&
            canRetryTransientStep(result.health, attempt, cause, byok)
          ) {
            emitTurnHealth(
              logger,
              userId,
              currentModel,
              result.health,
              AGENT_TURN_OUTCOME.ERROR,
              result.callStartedAt,
              modelsUsed
            );
            logRetry(logger, userId, currentModel, attempt + 1, 'transient');
            continue;
          }
          const throwFreshFailure =
            params.throwOnFreshFailure &&
            !turn.progressed &&
            !isAbortError(cause);
          if (throwFreshFailure) {
            emitTurnHealth(
              logger,
              userId,
              currentModel,
              result.health,
              AGENT_TURN_OUTCOME.ERROR,
              result.callStartedAt,
              modelsUsed
            );
            throw cause;
          }
          const nextModel =
            !isAbortError(cause) &&
            !params.abortSignal.aborted &&
            eligibleForStepFailover(
              safeToRerun(result.health),
              completedSteps,
              byok,
              failoverCandidates
            )
              ? takeAffordableRescue()
              : undefined;
          if (nextModel !== undefined) {
            emitTurnHealth(
              logger,
              userId,
              currentModel,
              result.health,
              AGENT_TURN_OUTCOME.ERROR,
              result.callStartedAt,
              modelsUsed
            );
            await failOverTo(
              nextModel,
              `continuation error: ${errorMessage(cause, byok)}`
            );
            failedOver = true;
            break stepAttempts;
          }
          if (fromStream) {
            logger.error({
              event: 'agent.run.error',
              userId,
              model: currentModel,
              error: errorMessage(cause, byok),
              ...(keyFailure ? { keyFailure } : {}),
            });
          }
          emitTurnHealth(
            logger,
            userId,
            currentModel,
            result.health,
            AGENT_TURN_OUTCOME.ERROR,
            result.callStartedAt,
            modelsUsed
          );
          yield errorEvent(
            byokProvider !== null && keyFailure !== null
              ? AIErrors.byokKeyFailed(byokProvider, keyFailure)
              : toError(cause, byok),
            result.usage
              ? turnUsageEvent(turnUsage, currentModel)
              : fromStream || turn.stepUsage.inputTokens > 0
                ? bestEffortUsage(currentModel, turn.stepUsage)
                : undefined
          );
          return;
        }
        case STEP_CALL_KIND.LEAKED: {
          if (result.usage) {
            accumulateTurnUsage(turnUsage, result.usage);
            spend.costUsd += callCostUsd(
              currentModel,
              input.pricingFor(currentModel),
              result.usage
            );
          }
          logger.warn({
            event: 'agent.turn.markup_leak',
            call: synthesizing ? 'synthesis' : 'final_step',
            userId,
            model: currentModel,
            upstream: result.health.upstream,
          });
          emitTurnHealth(
            logger,
            userId,
            currentModel,
            result.health,
            AGENT_TURN_OUTCOME.LEAKED,
            result.callStartedAt,
            modelsUsed
          );
          // Thinking already shown does not block a switch, as when the chain
          // falls through at the turn level: the client treats it as ephemeral.
          const nothingStreamed = result.health.textDeltas === 0;
          // A drain cut short by a stall or a stream error reports no usage,
          // and a provider may report partial counts, so such a leaked call
          // counts as the most it could have spent, on top of what it reported.
          if (!result.usage || !hasCompleteUsage(result.usage)) {
            const unreportedInputTokens =
              nextCallInputTokens + SYNTHESIS_REQUEST_TOKENS;
            unreportedLeakTokens +=
              unreportedInputTokens + synthesisMaxOutputTokens;
            spend.costUsd += callCostUsd(
              currentModel,
              input.pricingFor(currentModel),
              {
                inputTokens: unreportedInputTokens,
                outputTokens: synthesisMaxOutputTokens,
              }
            );
          }
          const nextModel = eligibleForStepFailover(
            nothingStreamed,
            completedSteps,
            byok,
            failoverCandidates
          )
            ? takeAffordableRescue()
            : undefined;
          if (nextModel !== undefined) {
            await failOverTo(nextModel, 'tool markup leak');
            failedOver = true;
            break stepAttempts;
          }
          yield errorEvent(
            AIErrors.providerError(TOOL_MARKUP_LEAK_REASON),
            turnUsageEvent(turnUsage, currentModel)
          );
          return;
        }
        case STEP_CALL_KIND.COMPLETED: {
          accumulateTurnUsage(turnUsage, result.usage);
          spend.costUsd += callCostUsd(
            currentModel,
            input.pricingFor(currentModel),
            result.usage
          );
          warnIfUsageIncomplete(result.usage);
          const { messages: stepMessages } = await result.response;
          const stepRows = fromResponseMessages(stepMessages);
          yield { type: 'step', messages: stepRows };
          const captured = params.proposals.captured;
          if (captured) {
            emitTurnHealth(
              logger,
              userId,
              currentModel,
              result.health,
              AGENT_TURN_OUTCOME.PROPOSAL,
              result.callStartedAt,
              modelsUsed
            );
            yield {
              type: 'proposal',
              proposal: captured,
              ...(captured.kind === 'share' && {
                readForeignContent:
                  input.historyReadForeignContent === true ||
                  readsForeignContent(readBeforeThisStep),
              }),
              usage: turnUsageEvent(turnUsage, currentModel),
            };
            return;
          }
          readBeforeThisStep.push(...stepRows);
          const wantsMoreTools =
            result.finishReason === FINISH_REASON_TOOL_CALLS;
          const stepNumber = completedSteps + 1;
          if (
            wantsMoreTools &&
            segmentEnd === null &&
            stepNumber < input.maxSteps
          ) {
            nextCallInputTokens = nextInputTokens(
              result.usage.inputTokens,
              result.usage.outputTokens,
              stepRows
            );
            const state = segmentStateOn(
              currentModel,
              stepNumber,
              cachedInputTokensOf(result.usage)
            );
            const end = segmentEndAfterToolStep(state);
            const cap =
              end === null
                ? 0
                : closingSynthesisCap(state, params.budgets.maxOutputTokens);
            if (end === null || cap > 0) {
              emitTurnHealth(
                logger,
                userId,
                currentModel,
                result.health,
                AGENT_TURN_OUTCOME.CONTINUED,
                result.callStartedAt,
                modelsUsed
              );
              history.push(...stepMessages);
              if (end !== null) {
                segmentEnd = end;
                synthesisMaxOutputTokens = cap;
                logSegmentClosed(state, end, cap);
              }
              advanceToNextStep = true;
              break stepAttempts;
            }
            logger.warn({
              event: 'agent.turn.synthesis_unaffordable',
              userId,
              model: currentModel,
              reason: end,
              overCostBudget: costRunsOut(state),
              spentTurnTokens: state.spentTurnTokens,
              spentTurnCostUsd: state.spentTurnCostUsd,
              nextInputTokens: state.nextInputTokens,
              maxTurnTokens: params.budgets.maxTurnTokens,
              maxTurnCostUsd: params.budgets.maxTurnCostUsd,
            });
            segmentEnd = end;
          }
          if (
            turn.textDeltas === 0 &&
            result.finishReason === FINISH_REASON_LENGTH
          ) {
            emitTurnHealth(
              logger,
              userId,
              currentModel,
              result.health,
              AGENT_TURN_OUTCOME.EMPTY,
              result.callStartedAt,
              modelsUsed
            );
            yield errorEvent(
              AIErrors.emptyCompletion(),
              turnUsageEvent(turnUsage, currentModel)
            );
            return;
          }
          let stopReason: AgentStopReason = AGENT_STOP_REASON.COMPLETED;
          if (result.finishReason === FINISH_REASON_CONTENT_FILTER) {
            stopReason = AGENT_STOP_REASON.CONTENT_FILTER;
            logger.warn({
              event: 'agent.turn.content_filtered',
              userId,
              model: currentModel,
            });
          } else if (segmentEnd !== null) {
            stopReason = segmentEnd;
          } else if (wantsMoreTools) {
            stopReason = AGENT_STOP_REASON.MAX_STEPS;
          } else if (result.finishReason === FINISH_REASON_LENGTH) {
            stopReason = AGENT_STOP_REASON.LENGTH;
            logger.warn({
              event: 'agent.turn.output_truncated',
              userId,
              model: currentModel,
              maxOutputTokens: params.budgets.maxOutputTokens,
            });
          }
          emitTurnHealth(
            logger,
            userId,
            currentModel,
            result.health,
            turn.textDeltas > 0
              ? AGENT_TURN_OUTCOME.DONE
              : AGENT_TURN_OUTCOME.EMPTY,
            result.callStartedAt,
            modelsUsed
          );
          yield {
            type: 'done',
            usage: turnUsageEvent(turnUsage, currentModel),
            sources: [...params.sources.values()],
            webSources: params.webSources.all,
            stopReason,
          };
          return;
        }
        default: {
          const _exhaustive: never = result;
          throw new Error(`Unhandled step call result: ${String(_exhaustive)}`);
        }
      }
    }

    if (failedOver) {
      continue;
    }
    if (advanceToNextStep) {
      completedSteps += 1;
      continue;
    }
    return;
  }
}

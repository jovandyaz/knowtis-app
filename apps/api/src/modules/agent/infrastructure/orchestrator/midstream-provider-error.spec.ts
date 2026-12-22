import type { LanguageModel, ToolSet } from 'ai';
import { simulateReadableStream, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createExecutionContext } from '../../../ai/testing/create-execution-context';
import { createMockConfig } from '../../../ai/testing/create-mock-config';
import { createTestChain } from '../../../ai/testing/create-test-chain';
import type { AgentEvent } from '../../domain/agent-event';
import type { AgentToolRegistry } from './agent-tool.registry';
import { AiSdkAgentOrchestrator } from './ai-sdk-agent.orchestrator';

type StreamResult = Awaited<ReturnType<MockLanguageModelV4['doStream']>>;
type StreamPart = StreamResult extends { stream: ReadableStream<infer P> }
  ? P
  : never;
type FinishReason = Extract<
  StreamPart,
  { type: 'finish' }
>['finishReason']['unified'];

const MODEL = 'anthropic:claude-sonnet-4-20250514';
const FALLBACK = 'openai:gpt-4o-mini';
const PARTIAL = 'La respuesta empieza';
const ANSWER = 'Respuesta completa.';
const INPUT_TOKENS = 10;
const OUTPUT_TOKENS = 5;
const PROVIDER_FAILURE = {
  type: 'error',
  error: Object.assign(new Error('upstream overloaded'), { statusCode: 503 }),
} satisfies StreamPart;

function finish(unified: FinishReason): StreamPart {
  return {
    type: 'finish',
    finishReason: { unified, raw: undefined },
    usage: {
      inputTokens: {
        total: INPUT_TOKENS,
        noCache: INPUT_TOKENS,
        cacheRead: 0,
        cacheWrite: 0,
      },
      outputTokens: { total: OUTPUT_TOKENS, text: OUTPUT_TOKENS, reasoning: 0 },
    },
  };
}

function text(delta: string): StreamPart[] {
  return [
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta },
    { type: 'text-end', id: 't1' },
  ];
}

const TOOL_CALL: StreamPart = {
  type: 'tool-call',
  toolCallId: 'call-1',
  toolName: 'searchNotes',
  input: '{}',
};
const FULL_ANSWER = [...text(ANSWER), finish('stop')];

function setup(calls: Record<string, StreamPart[][]>) {
  const config = createMockConfig({
    OPENAI_API_KEY: 'test-openai-key',
    AI_AGENT_MAX_MS: 120_000,
    AI_AGENT_STALL_MS: 60_000,
    AI_AGENT_TTFT_MS: 60_000,
    AI_AGENT_MAX_OUTPUT_TOKENS: 4096,
    AI_AGENT_SYNTHESIS_RESERVE_TOKENS: 12_000,
    AI_AGENT_SYNTHESIS_RESERVE_MS: 30_000,
    AI_MAX_RETRIES: 0,
  });
  const { registry, chain } = createTestChain(config, FALLBACK);
  const served: string[] = [];
  vi.spyOn(registry, 'languageModel').mockImplementation(
    (model: string): LanguageModel =>
      new MockLanguageModelV4({
        doStream: async () => {
          served.push(model);
          const parts = calls[model]?.shift();
          if (!parts) {
            throw new Error(`unexpected call to ${model}`);
          }
          return {
            stream: simulateReadableStream<StreamPart>({
              chunks: [{ type: 'stream-start', warnings: [] }, ...parts],
            }),
          };
        },
      })
  );
  const tools: ToolSet = {
    searchNotes: tool({
      inputSchema: z.object({}),
      execute: async () => [],
    }),
  };
  const orchestrator = new AiSdkAgentOrchestrator(
    config,
    { resolve: () => tools } as unknown as AgentToolRegistry,
    registry,
    chain
  );
  const run = async (byokApiKey?: string): Promise<AgentEvent[]> => {
    const events: AgentEvent[] = [];
    for await (const event of orchestrator.run({
      execution: createExecutionContext({ userId: 'u1' }),
      messages: [{ role: 'user', content: 'hola' }],
      model: MODEL,
      maxSteps: 4,
      maxTurnTokens: 150_000,
      maxTurnCostUsd: Number.POSITIVE_INFINITY,
      pricingFor: () => undefined,
      ...(byokApiKey ? { byokApiKey } : {}),
    })) {
      events.push(event);
    }
    return events;
  };
  return {
    run,
    served,
    recordFailure: vi.spyOn(chain.cooldown, 'recordFailure'),
    recordSuccess: vi.spyOn(chain.cooldown, 'recordSuccess'),
  };
}

function textOf(events: AgentEvent[]): string {
  return events
    .map((event) => (event.type === 'chunk' ? event.text : ''))
    .join('');
}

describe('a provider error sent inside a 200 stream', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe.each<FinishReason>(['error', 'other'])(
    'when the provider then closes the step as %s',
    (closing) => {
      const failed = [PROVIDER_FAILURE, finish(closing)];

      it('answers with the next model when nothing was shown', async () => {
        const { run, served, recordFailure } = setup({
          [MODEL]: [failed],
          [FALLBACK]: [FULL_ANSWER],
        });

        const events = await run();

        expect(served).toEqual([MODEL, FALLBACK]);
        expect(textOf(events)).toBe(ANSWER);
        expect(events.at(-1)).toMatchObject({
          type: 'done',
          usage: { model: FALLBACK },
        });
        expect(recordFailure).toHaveBeenCalledWith('anthropic');
      });

      it('keeps the partial answer, reports the error and counts the failure', async () => {
        const { run, served, recordFailure, recordSuccess } = setup({
          [MODEL]: [[...text(PARTIAL), ...failed]],
        });

        const events = await run();

        expect(served).toEqual([MODEL]);
        expect(textOf(events)).toBe(PARTIAL);
        expect(events.at(-1)).toMatchObject({
          type: 'error',
          error: { code: 'AI_PROVIDER_OVERLOADED' },
          usage: { inputTokens: INPUT_TOKENS, outputTokens: OUTPUT_TOKENS },
        });
        expect(events.some((event) => event.type === 'done')).toBe(false);
        expect(recordFailure).toHaveBeenCalledWith('anthropic');
        expect(recordSuccess).not.toHaveBeenCalled();
      });

      it('fails a continuation step over and bills the failed call too', async () => {
        const { run, served } = setup({
          [MODEL]: [[TOOL_CALL, finish('tool-calls')], failed],
          [FALLBACK]: [FULL_ANSWER],
        });

        const events = await run();

        expect(served).toEqual([MODEL, MODEL, FALLBACK]);
        expect(textOf(events)).toBe(ANSWER);
        expect(events.at(-1)).toMatchObject({
          type: 'done',
          usage: {
            inputTokens: 3 * INPUT_TOKENS,
            outputTokens: 3 * OUTPUT_TOKENS,
          },
        });
      });

      it('retries a BYOK turn once on the same model', async () => {
        const { run, served } = setup({ [MODEL]: [failed, FULL_ANSWER] });

        const events = await run('user-key');

        expect(served).toEqual([MODEL, MODEL]);
        expect(events.at(-1)).toMatchObject({ type: 'done' });
      });
    }
  );

  it('reports the error when the last candidate fails too', async () => {
    const { run } = setup({
      [MODEL]: [[PROVIDER_FAILURE]],
      [FALLBACK]: [[PROVIDER_FAILURE]],
    });

    const events = await run();

    expect(events).toEqual([
      expect.objectContaining({
        type: 'error',
        error: expect.objectContaining({ code: 'AI_PROVIDER_OVERLOADED' }),
      }),
    ]);
  });

  it('reports a step the provider closes as failed without an error part', async () => {
    const { run } = setup({ [MODEL]: [[...text(PARTIAL), finish('error')]] });

    expect((await run()).at(-1)).toMatchObject({
      type: 'error',
      error: { code: 'AI_PROVIDER_ERROR' },
    });
  });

  it('completes the turn when the model still finishes its answer', async () => {
    const { run } = setup({
      [MODEL]: [[...text(ANSWER), PROVIDER_FAILURE, finish('stop')]],
    });

    const events = await run();

    expect(textOf(events)).toBe(ANSWER);
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      stopReason: 'completed',
    });
  });
});

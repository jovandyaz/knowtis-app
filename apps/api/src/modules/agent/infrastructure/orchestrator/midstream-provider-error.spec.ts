import type { ModelPricing } from '@jovandyaz/llm-router';
import { Logger } from '@nestjs/common';
import type { LanguageModel, ToolSet } from 'ai';
import { simulateReadableStream, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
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

function finish(
  unified: FinishReason,
  inputTokens = INPUT_TOKENS,
  cache = { read: 0, write: 0 },
  raw?: string
): StreamPart {
  return {
    type: 'finish',
    finishReason: { unified, raw },
    usage: {
      inputTokens: {
        total: inputTokens,
        noCache: inputTokens - cache.read - cache.write,
        cacheRead: cache.read,
        cacheWrite: cache.write,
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

const TOOL_CALL = {
  type: 'tool-call',
  toolCallId: 'call-1',
  toolName: 'searchNotes',
  input: '{}',
} satisfies StreamPart;
const FULL_ANSWER = [...text(ANSWER), finish('stop')];

interface RunOptions {
  byokApiKey?: string;
  maxTurnTokens?: number;
  maxTurnCostUsd?: number;
  pricing?: ModelPricing;
}

function setup(calls: Record<string, (StreamPart | Error)[][]>) {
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
  const unavailable = new Set<string>();
  vi.spyOn(registry, 'languageModel').mockImplementation(
    (model: string): LanguageModel => {
      if (unavailable.has(model)) {
        throw new Error(`${model} is not configured`);
      }
      return new MockLanguageModelV4({
        doStream: async () => {
          served.push(model);
          const parts = calls[model]?.shift();
          if (!parts) {
            throw new Error(`unexpected call to ${model}`);
          }
          return {
            stream: simulateReadableStream<StreamPart | Error>({
              chunks: [{ type: 'stream-start', warnings: [] }, ...parts],
            }).pipeThrough(
              new TransformStream<StreamPart | Error, StreamPart>({
                transform(part, controller) {
                  if (part instanceof Error) {
                    controller.error(part);
                  } else {
                    controller.enqueue(part);
                  }
                },
              })
            ),
          };
        },
      });
    }
  );
  const searchNotes = vi.fn(async (): Promise<unknown[]> => []);
  const tools: ToolSet = {
    searchNotes: tool({
      inputSchema: z.object({}),
      execute: searchNotes,
    }),
  };
  const orchestrator = new AiSdkAgentOrchestrator(
    config,
    { resolve: () => tools } as unknown as AgentToolRegistry,
    registry,
    chain
  );
  const run = async ({
    byokApiKey,
    maxTurnTokens = 150_000,
    maxTurnCostUsd = Number.POSITIVE_INFINITY,
    pricing,
  }: RunOptions = {}): Promise<AgentEvent[]> => {
    const events: AgentEvent[] = [];
    for await (const event of orchestrator.run({
      execution: createExecutionContext({ userId: 'u1' }),
      messages: [{ role: 'user', content: 'hola' }],
      model: MODEL,
      maxSteps: 4,
      maxTurnTokens,
      maxTurnCostUsd,
      pricingFor: () => pricing,
      ...(byokApiKey ? { byokApiKey } : {}),
    })) {
      events.push(event);
    }
    return events;
  };
  return {
    run,
    served,
    unavailable,
    searchNotes,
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
  let warn: MockInstance<Logger['warn']>;

  beforeEach(() => {
    warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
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
          usage: {
            model: FALLBACK,
            inputTokens: 2 * INPUT_TOKENS,
            outputTokens: 2 * OUTPUT_TOKENS,
          },
        });
        expect(recordFailure).toHaveBeenCalledExactlyOnceWith('anthropic');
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
        expect(recordFailure).toHaveBeenCalledExactlyOnceWith('anthropic');
        expect(recordSuccess).not.toHaveBeenCalled();
      });

      it('fails a continuation step over and bills the failed call too', async () => {
        const { run, served, recordFailure } = setup({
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
        expect(recordFailure).toHaveBeenCalledExactlyOnceWith('anthropic');
      });

      it('retries a BYOK turn once on the same model', async () => {
        const { run, served } = setup({ [MODEL]: [failed, FULL_ANSWER] });

        const events = await run({ byokApiKey: 'user-key' });

        expect(served).toEqual([MODEL, MODEL]);
        expect(events.at(-1)).toMatchObject({
          type: 'done',
          usage: {
            inputTokens: 2 * INPUT_TOKENS,
            outputTokens: 2 * OUTPUT_TOKENS,
          },
        });
      });

      it('switches models after a tool call the failure kept from running', async () => {
        const toolCallThenFailed = [TOOL_CALL, ...failed];
        const { run, served, searchNotes } = setup({
          [MODEL]: [[TOOL_CALL, finish('tool-calls')], toolCallThenFailed],
          [FALLBACK]: [FULL_ANSWER],
        });

        const events = await run();

        expect(served).toEqual([MODEL, MODEL, FALLBACK]);
        expect(searchNotes).toHaveBeenCalledTimes(1);
        expect(events.at(-1)).toMatchObject({ type: 'done' });
      });

      it.each([
        ['malformed arguments', { ...TOOL_CALL, input: '{"query' }],
        ['an unknown tool', { ...TOOL_CALL, toolName: 'missing' }],
      ])('switches models after a call with %s', async (_, invalidCall) => {
        const { run, served, searchNotes } = setup({
          [MODEL]: [
            [TOOL_CALL, finish('tool-calls')],
            [invalidCall, ...failed],
          ],
          [FALLBACK]: [FULL_ANSWER],
        });

        const events = await run();

        expect(served).toEqual([MODEL, MODEL, FALLBACK]);
        expect(searchNotes).toHaveBeenCalledTimes(1);
        expect(events.at(-1)).toMatchObject({ type: 'done' });
      });

      it('does not switch models after partial text in a continuation step', async () => {
        const { run, served } = setup({
          [MODEL]: [
            [TOOL_CALL, finish('tool-calls')],
            [...text(PARTIAL), ...failed],
          ],
        });

        const events = await run();

        expect(served).toEqual([MODEL, MODEL]);
        expect(textOf(events)).toBe(PARTIAL);
        expect(events.at(-1)).toMatchObject({
          type: 'error',
          usage: {
            inputTokens: 2 * INPUT_TOKENS,
            outputTokens: 2 * OUTPUT_TOKENS,
          },
        });
      });
    }
  );

  it.each([
    { budget: 'USD', maxTurnTokens: 10_000_000, maxTurnCostUsd: 0.5 },
    { budget: 'token', maxTurnTokens: 500_000, maxTurnCostUsd: 10 },
  ])(
    'charges the failed call to the $budget budget before a rescue',
    async ({ maxTurnTokens, maxTurnCostUsd }) => {
      const { run, served } = setup({
        [MODEL]: [
          [TOOL_CALL, finish('tool-calls')],
          [PROVIDER_FAILURE, finish('error', 1_000_000)],
        ],
        [FALLBACK]: [FULL_ANSWER],
      });

      const events = await run({
        maxTurnTokens,
        maxTurnCostUsd,
        pricing: { inputCostPerToken: 1e-6, outputCostPerToken: 1e-6 },
      });

      expect(served).toEqual([MODEL, MODEL]);
      expect(events.at(-1)).toMatchObject({ type: 'error' });
    }
  );

  it.each([
    { budget: 'USD', maxTurnTokens: 10_000_000, maxTurnCostUsd: 0.5 },
    { budget: 'token', maxTurnTokens: 500_000, maxTurnCostUsd: 10 },
  ])(
    'charges a failed first call to the $budget budget of the model that takes over',
    async ({ maxTurnTokens, maxTurnCostUsd }) => {
      const { run, served } = setup({
        [MODEL]: [[PROVIDER_FAILURE, finish('error', 1_000_000)]],
        [FALLBACK]: [[TOOL_CALL, finish('tool-calls')]],
      });

      const events = await run({
        maxTurnTokens,
        maxTurnCostUsd,
        pricing: { inputCostPerToken: 1e-6, outputCostPerToken: 1e-6 },
      });

      expect(served).toEqual([MODEL, FALLBACK]);
      expect(events.at(-1)).toMatchObject({
        type: 'done',
        stopReason: 'token_budget',
      });
    }
  );

  it('reports the cached input of a failed turn', async () => {
    const { run } = setup({
      [MODEL]: [
        [
          ...text(PARTIAL),
          PROVIDER_FAILURE,
          finish('error', INPUT_TOKENS, { read: 4, write: 3 }),
        ],
      ],
    });

    expect((await run()).at(-1)).toMatchObject({
      type: 'error',
      usage: { cacheReadTokens: 4, cacheWriteTokens: 3 },
    });
  });

  it('reports what the first model spent when the last one cannot start', async () => {
    const { run, unavailable } = setup({
      [MODEL]: [[PROVIDER_FAILURE, finish('error')]],
    });
    unavailable.add(FALLBACK);

    expect((await run()).at(-1)).toMatchObject({
      type: 'error',
      usage: { inputTokens: INPUT_TOKENS, outputTokens: OUTPUT_TOKENS },
    });
  });

  it.each([
    ['succeeded', async () => []],
    [
      'failed',
      async () => {
        throw new Error('tool failure');
      },
    ],
  ])(
    'never switches models after a first call whose tool ran and %s',
    async (_, execute) => {
      const { run, served, searchNotes } = setup({
        [MODEL]: [[TOOL_CALL, finish('tool-calls'), PROVIDER_FAILURE]],
        [FALLBACK]: [[TOOL_CALL, finish('tool-calls')], FULL_ANSWER],
      });
      searchNotes.mockImplementation(execute);

      await run();

      expect(served).not.toContain(FALLBACK);
      expect(searchNotes).toHaveBeenCalledTimes(1);
    }
  );

  it('gives up on a BYOK turn that is overloaded twice', async () => {
    const overloaded = [PROVIDER_FAILURE, finish('error')];
    const { run, served } = setup({ [MODEL]: [overloaded, overloaded] });

    const events = await run({ byokApiKey: 'user-key' });

    expect(served).toEqual([MODEL, MODEL]);
    expect(events.at(-1)).toMatchObject({ type: 'error' });
  });

  it('warns when a call that had answered fails without reporting usage', async () => {
    const { run } = setup({
      [MODEL]: [[...text(PARTIAL), new Error('socket reset')]],
    });

    expect((await run()).at(-1)).toMatchObject({ type: 'error' });

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'agent.turn.usage_incomplete',
        model: MODEL,
      })
    );
  });

  it('does not retry a BYOK turn whose error is not an overload', async () => {
    const { run, served } = setup({
      [MODEL]: [
        [{ type: 'error', error: new Error('bad request') }, finish('error')],
      ],
    });

    const events = await run({ byokApiKey: 'user-key' });

    expect(served).toEqual([MODEL]);
    expect(events.at(-1)).toMatchObject({ type: 'error' });
  });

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

  it.each<FinishReason>(['error', 'interrupted', 'other'])(
    'reports a step that ends as %s without an error part',
    async (closing) => {
      const { run, recordFailure } = setup({
        [MODEL]: [[...text(PARTIAL), finish(closing)]],
      });

      expect((await run()).at(-1)).toMatchObject({
        type: 'error',
        error: { code: 'AI_PROVIDER_ERROR' },
      });
      expect(recordFailure).toHaveBeenCalledExactlyOnceWith('anthropic');
    }
  );

  it.each([
    ['closes as other', [finish('other')]],
    ['has no finish part', [{ type: 'text-start', id: 't1' } as const]],
  ])('answers with the next model when a cut stream %s', async (_, cut) => {
    const { run, served } = setup({
      [MODEL]: [cut],
      [FALLBACK]: [FULL_ANSWER],
    });

    const events = await run();

    expect(served).toEqual([MODEL, FALLBACK]);
    expect(textOf(events)).toBe(ANSWER);
  });

  it('reports partial text whose stream has no finish part', async () => {
    const { run } = setup({ [MODEL]: [text(PARTIAL)] });

    const events = await run();

    expect(textOf(events)).toBe(PARTIAL);
    expect(events.at(-1)).toMatchObject({ type: 'error' });
  });

  it('completes a step whose provider gave a reason the SDK cannot map', async () => {
    const { run } = setup({
      [MODEL]: [
        [
          ...text(ANSWER),
          finish('other', INPUT_TOKENS, undefined, 'provider_specific'),
        ],
      ],
    });

    expect((await run()).at(-1)).toMatchObject({
      type: 'done',
      stopReason: 'completed',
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

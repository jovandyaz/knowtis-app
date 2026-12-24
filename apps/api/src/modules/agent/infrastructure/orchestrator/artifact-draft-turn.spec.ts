import { Logger } from '@nestjs/common';
import type { LanguageModel } from 'ai';
import { tool } from 'ai';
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

import {
  AGENT_STOP_REASON,
  ARTIFACT_DRAFT_STATUS,
  type AgentArtifactDraft,
} from '@knowtis/shared-types';

import { createExecutionContext } from '../../../ai/testing/create-execution-context';
import { createMockConfig } from '../../../ai/testing/create-mock-config';
import { createTestChain } from '../../../ai/testing/create-test-chain';
import type { FeatureFlagsService } from '../../../feature-flags/feature-flags.service';
import type { AgentEvent } from '../../domain/agent-event';
import { ARTIFACT_DRAFT_TOOL } from '../../domain/artifact-draft';
import type { AgentRunInput } from '../../domain/ports/agent-orchestrator.port';
import type { RetrievalPort } from '../../domain/ports/retrieval.port';
import type { AgentToolGroup } from '../tools/agent-tool';
import { ArtifactToolGroup } from '../tools/artifact.tool-group';
import { AgentToolRegistry } from './agent-tool.registry';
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
const CALL_ID = 'tool_0';
const NOTE_ID = '8f14e45f-ceea-4671-9f1b-8f0c1c2d3e4f';
const TITLE = 'Orbit sentinel-title';
const HTML = '<title>Orbit</title><p>sentinel-html</p>';
const CUT_HTML = '<title>Orbit</title><p>senti';
const INPUT = { noteId: NOTE_ID, title: TITLE, html: HTML };
const HANG = Symbol('hang');
const PROVIDER_FAILURE: StreamPart = {
  type: 'error',
  error: Object.assign(new Error('upstream overloaded'), { statusCode: 503 }),
};
const { STREAMING, READY, REJECTED, INCOMPLETE } = ARTIFACT_DRAFT_STATUS;

const finish = (unified: FinishReason): StreamPart => ({
  type: 'finish',
  finishReason: { unified, raw: unified },
  usage: {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  },
});

const text = (delta: string): StreamPart[] => [
  { type: 'text-start', id: 't1' },
  { type: 'text-delta', id: 't1', delta },
  { type: 'text-end', id: 't1' },
];

const callOf = (
  input: string,
  toolName = ARTIFACT_DRAFT_TOOL,
  toolCallId = CALL_ID
): StreamPart => ({ type: 'tool-call', toolCallId, toolName, input });

const inputDeltas = (json: string, id = CALL_ID): StreamPart[] => [
  { type: 'tool-input-start', id, toolName: ARTIFACT_DRAFT_TOOL },
  ...(json.match(/.{1,20}/gs) ?? []).map(
    (delta): StreamPart => ({ type: 'tool-input-delta', id, delta })
  ),
];

const writtenDraft = (input: object = INPUT, id = CALL_ID): StreamPart[] => [
  ...inputDeltas(JSON.stringify(input), id),
  { type: 'tool-input-end', id },
  callOf(JSON.stringify(input), ARTIFACT_DRAFT_TOOL, id),
];

const CUT_JSON = JSON.stringify({ ...INPUT, html: CUT_HTML }).slice(0, -2);
const CUT_DRAFT = inputDeltas(CUT_JSON);
const ANSWER = [...text('Aquí lo tienes.'), finish('stop')];

type Chunk = StreamPart | Error | typeof HANG;

function streamOf(
  chunks: readonly Chunk[],
  signal: AbortSignal | undefined
): ReadableStream<StreamPart> {
  const pending = [...chunks];
  return new ReadableStream<StreamPart>({
    async pull(controller) {
      const chunk = pending.shift();
      if (chunk === undefined) {
        controller.close();
      } else if (chunk === HANG) {
        await new Promise<void>((resolve) => {
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        controller.error(new DOMException('Aborted', 'AbortError'));
      } else if (chunk instanceof Error) {
        controller.error(chunk);
      } else {
        controller.enqueue(chunk);
      }
    },
  });
}

const search = vi.fn();
const webSearch: AgentToolGroup = {
  name: 'web',
  availableIn: () => true,
  build: () => ({
    webSearch: tool({
      inputSchema: z.object({}),
      execute: search,
    }),
  }),
};

const getBody = vi.fn();

function setup(
  calls: Record<string, Chunk[][]>,
  { stallMs = 60_000, switchedOn = true } = {}
) {
  const config = createMockConfig({
    OPENAI_API_KEY: 'test-openai-key',
    AI_AGENT_MAX_MS: 120_000,
    AI_AGENT_STALL_MS: stallMs,
    AI_AGENT_TTFT_MS: 60_000,
    AI_AGENT_MAX_OUTPUT_TOKENS: 4096,
    AI_AGENT_SYNTHESIS_RESERVE_TOKENS: 12_000,
    AI_AGENT_SYNTHESIS_RESERVE_MS: 30_000,
    AI_MAX_RETRIES: 0,
  });
  const { registry, chain } = createTestChain(config, FALLBACK);
  const served: string[] = [];
  const offers: { tools: string[]; system: string }[] = [];
  vi.spyOn(registry, 'languageModel').mockImplementation(
    (model: string): LanguageModel =>
      new MockLanguageModelV4({
        doStream: async ({ abortSignal, tools, prompt }) => {
          served.push(model);
          offers.push({
            tools: (tools ?? []).map(({ name }) => name),
            system: JSON.stringify(
              prompt.filter(({ role }) => role === 'system')
            ),
          });
          const chunks = calls[model]?.shift();
          if (!chunks) {
            throw new Error(`unexpected call to ${model}`);
          }
          return {
            stream: streamOf(
              [{ type: 'stream-start', warnings: [] }, ...chunks],
              abortSignal
            ),
          };
        },
      })
  );
  const orchestrator = new AiSdkAgentOrchestrator(
    config,
    new AgentToolRegistry([
      webSearch,
      new ArtifactToolGroup(
        { isEnabled: async () => switchedOn } as unknown as FeatureFlagsService,
        { getBody } as unknown as RetrievalPort
      ),
    ]),
    registry,
    chain
  );
  const run = async (
    overrides: Partial<AgentRunInput> = {},
    onEvent: (event: AgentEvent) => void = () => undefined
  ): Promise<AgentEvent[]> => {
    const events: AgentEvent[] = [];
    for await (const event of orchestrator.run({
      execution: createExecutionContext({ userId: 'u1' }),
      messages: [{ role: 'user', content: 'dibuja la órbita' }],
      model: MODEL,
      maxSteps: 4,
      maxTurnTokens: 150_000,
      maxTurnCostUsd: Number.POSITIVE_INFINITY,
      pricingFor: () => undefined,
      ...overrides,
    })) {
      events.push(event);
      onEvent(event);
    }
    return events;
  };
  return { run, served, offers };
}

const draftsOf = (events: readonly AgentEvent[]): AgentArtifactDraft[] =>
  events.flatMap((event) =>
    event.type === 'artifact-draft' ? [event.draft] : []
  );

const statusesOf = (events: readonly AgentEvent[]) =>
  draftsOf(events).map(({ status }) => status);

let log: MockInstance<Logger['log']>;
let warn: MockInstance<Logger['warn']>;
let error: MockInstance<Logger['error']>;
let consoleError: MockInstance<typeof console.error>;

beforeEach(() => {
  getBody.mockReset().mockResolvedValue({ title: 'Física', html: '' });
  search.mockReset().mockResolvedValue({ results: [] });
  log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  error = vi
    .spyOn(Logger.prototype, 'error')
    .mockImplementation(() => undefined);
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('an HTML draft in a turn', () => {
  it.each<[string, boolean, Partial<AgentRunInput>, boolean]>([
    ['a turn with the flag on', true, {}, true],
    ['a turn with the flag off', false, {}, false],
    ['a resume leg', true, { resume: { outcome: 'Created "Plan"' } }, false],
  ])(
    'is offered and explained together, or not at all: %s',
    async (_what, switchedOn, input, offered) => {
      const { run, offers } = setup({ [MODEL]: [ANSWER] }, { switchedOn });

      await run(input);

      expect(offers).toHaveLength(1);
      expect(offers[0].tools.includes(ARTIFACT_DRAFT_TOOL)).toBe(offered);
      expect(offers[0].system.includes(ARTIFACT_DRAFT_TOOL)).toBe(offered);
    }
  );

  it('streams while it is written, then is ready before the step that keeps it', async () => {
    const { run } = setup({
      [MODEL]: [[...writtenDraft(), finish('tool-calls')], ANSWER],
    });

    const events = await run();

    expect(events.map(({ type }) => type)).toEqual([
      'artifact-draft',
      'artifact-draft',
      'step',
      'chunk',
      'step',
      'done',
    ]);
    expect(draftsOf(events)).toMatchObject([
      { status: STREAMING, toolCallId: CALL_ID, title: TITLE },
      { status: READY, title: TITLE, html: HTML, noteId: NOTE_ID },
    ]);
  });

  it('is ready with the whole html when the provider streams no input', async () => {
    const { run } = setup({
      [MODEL]: [[callOf(JSON.stringify(INPUT)), finish('tool-calls')], ANSWER],
    });

    expect(draftsOf(await run())).toMatchObject([
      { status: READY, html: HTML },
    ]);
  });

  it.each<[string, Partial<AgentRunInput>, boolean]>([
    ['clean', {}, false],
    [
      'tainted by the loaded history',
      { historyReadForeignContent: true },
      true,
    ],
  ])(
    'is %s from its first state to its last',
    async (_what, input, tainted) => {
      const { run } = setup({
        [MODEL]: [[...writtenDraft(), finish('tool-calls')], ANSWER],
      });

      expect(
        draftsOf(await run(input)).map((draft) => [draft.status, draft.tainted])
      ).toEqual([
        [STREAMING, tainted],
        [READY, tainted],
      ]);
    }
  );

  it('is tainted once an earlier step of the turn read the web, not by a search of its own step', async () => {
    const { run } = setup({
      [MODEL]: [
        [
          callOf('{}', 'webSearch', 'w1'),
          ...writtenDraft({
            ...INPUT,
            html: '<img src="https://a.example/x">',
          }),
          finish('tool-calls'),
        ],
        [...writtenDraft(), finish('tool-calls')],
        ANSWER,
      ],
    });

    expect(
      draftsOf(await run()).map((draft) => [draft.status, draft.tainted])
    ).toEqual([
      [STREAMING, false],
      [REJECTED, false],
      [STREAMING, true],
      [READY, true],
    ]);
  });

  it('settles a call id the provider reuses once per step', async () => {
    const { run } = setup({
      [MODEL]: [
        [
          ...writtenDraft({ ...INPUT, html: '<base href="/x">' }),
          finish('tool-calls'),
        ],
        [...writtenDraft(), finish('tool-calls')],
        ANSWER,
      ],
    });

    const drafts = draftsOf(await run());

    expect(drafts.map(({ status }) => status)).toEqual([
      STREAMING,
      REJECTED,
      STREAMING,
      READY,
    ]);
    expect(drafts[1]).toMatchObject({ rejection: { code: 'base_tag' } });
    expect(new Set(drafts.map(({ toolCallId }) => toolCallId))).toEqual(
      new Set([CALL_ID])
    );
  });

  it('accepts one of two drafts written in the same step', async () => {
    const { run } = setup({
      [MODEL]: [
        [
          ...writtenDraft(INPUT, 'a'),
          ...writtenDraft(INPUT, 'b'),
          finish('tool-calls'),
        ],
        ANSWER,
      ],
    });

    const settled = draftsOf(await run()).filter(
      ({ status }) => status !== STREAMING
    );

    expect(settled.map(({ status }) => status).sort()).toEqual([
      READY,
      REJECTED,
    ]);
  });

  it('never logs an input the tool did not accept', async () => {
    const { run } = setup({
      [MODEL]: [
        [
          ...writtenDraft({ ...INPUT, noteId: 'not-an-id' }),
          finish('tool-calls'),
        ],
        ANSWER,
      ],
    });

    expect(statusesOf(await run())).toEqual([STREAMING, REJECTED]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'agent.tool.error',
        toolName: ARTIFACT_DRAFT_TOOL,
        code: 'INVALID_INPUT',
      })
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('sentinel');
  });
});

describe('an HTML draft the model never finishes', () => {
  const incomplete = {
    status: INCOMPLETE,
    toolCallId: CALL_ID,
    title: TITLE,
    html: CUT_HTML,
  };

  it.each([
    ['sends nothing more', []],
    ['closes the cut input as a call', [callOf(CUT_JSON)]],
    ['replaces the cut input with an empty call', [callOf('{}')]],
  ])(
    'is incomplete when the token cap cuts it and the provider %s',
    async (_what, closing) => {
      const { run } = setup({
        [MODEL]: [
          [...text('Ahí va.'), ...CUT_DRAFT, ...closing, finish('length')],
        ],
      });

      const events = await run();

      expect(statusesOf(events)).toEqual([STREAMING, INCOMPLETE]);
      expect(draftsOf(events).at(-1)).toMatchObject(incomplete);
      expect(events.at(-1)).toMatchObject({
        type: 'done',
        stopReason: AGENT_STOP_REASON.LENGTH,
      });
    }
  );

  it.each([
    ['cannot be parsed', finish('tool-calls')],
    ['the token cap cut', finish('length')],
  ])('logs none of an input that %s', async (_what, ending) => {
    const { run } = setup({
      [MODEL]: [
        [...text('Ahí va.'), ...CUT_DRAFT, callOf(CUT_JSON), ending],
        ANSWER,
      ],
    });

    expect(statusesOf(await run())).toEqual([STREAMING, INCOMPLETE]);

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'agent.tool.error',
        code: 'INVALID_INPUT',
      })
    );
    expect(
      JSON.stringify(
        [log, warn, error, consoleError].map((spy) => spy.mock.calls)
      )
    ).not.toContain('senti');
  });

  it('does not count as an answer', async () => {
    const { run } = setup({ [MODEL]: [[...CUT_DRAFT, finish('length')]] });

    expect((await run()).at(-1)).toMatchObject({
      type: 'error',
      error: { code: 'AI_EMPTY_COMPLETION' },
    });
  });

  it.each<[string, Chunk[]]>([
    ['reports an error', [PROVIDER_FAILURE, finish('error')]],
    ['breaks', [new Error('socket hang up')]],
  ])(
    'leaves the turn free to answer with the next model when the first stream %s',
    async (_what, ending) => {
      const { run, served } = setup({
        [MODEL]: [[...CUT_DRAFT, ...ending]],
        [FALLBACK]: [[...writtenDraft(), finish('tool-calls')], ANSWER],
      });

      const events = await run();

      expect(served).toEqual([MODEL, FALLBACK, FALLBACK]);
      expect(statusesOf(events)).toEqual([
        STREAMING,
        INCOMPLETE,
        STREAMING,
        READY,
      ]);
      expect(draftsOf(events)[1]).toMatchObject(incomplete);
      expect(events.at(-1)).toMatchObject({ type: 'done' });
    }
  );

  it('leaves a later step free to fail over too', async () => {
    const { run, served } = setup({
      [MODEL]: [
        [callOf('{}', 'webSearch', 'w1'), finish('tool-calls')],
        [...CUT_DRAFT, PROVIDER_FAILURE, finish('error')],
      ],
      [FALLBACK]: [ANSWER],
    });

    const events = await run();

    expect(served).toEqual([MODEL, MODEL, FALLBACK]);
    expect(statusesOf(events)).toEqual([STREAMING, INCOMPLETE]);
    expect(events.at(-1)).toMatchObject({ type: 'done' });
  });

  it('is incomplete when the turn is aborted while the tool checks it', async () => {
    const abort = new AbortController();
    getBody.mockImplementation(async () => {
      abort.abort();
      return { title: 'Física', html: '' };
    });
    const { run } = setup({
      [MODEL]: [[...writtenDraft(), finish('tool-calls')]],
    });

    const events = await run({ signal: abort.signal });

    expect(getBody).toHaveBeenCalledOnce();
    expect(statusesOf(events)).toEqual([STREAMING, INCOMPLETE]);
    expect(events.at(-1)).toMatchObject({ type: 'aborted' });
  });

  it('is incomplete, not ready, when the turn is aborted after the tool accepted it, as nothing stores its step', async () => {
    const abort = new AbortController();
    search.mockImplementation(async () => {
      await vi.waitFor(() =>
        expect(log).toHaveBeenCalledWith(
          expect.objectContaining({ event: 'agent.artifact.drafted' })
        )
      );
      abort.abort();
      return { results: [] };
    });
    const { run } = setup({
      [MODEL]: [
        [
          ...writtenDraft(),
          callOf('{}', 'webSearch', 'w1'),
          finish('tool-calls'),
        ],
      ],
    });

    const events = await run({ signal: abort.signal });

    expect(events.map(({ type }) => type)).toEqual([
      'artifact-draft',
      'artifact-draft',
      'aborted',
    ]);
    expect(statusesOf(events)).toEqual([STREAMING, INCOMPLETE]);
  });

  it('is incomplete before the error when the stream goes silent', async () => {
    const { run } = setup(
      { [MODEL]: [[...text('Va.'), ...CUT_DRAFT, HANG]] },
      { stallMs: 50 }
    );

    const events = await run();

    expect(statusesOf(events)).toEqual([STREAMING, INCOMPLETE]);
    expect(events.at(-1)).toMatchObject({ type: 'error' });
  });

  it('is incomplete before the turn reports it was aborted, with nothing after', async () => {
    const abort = new AbortController();
    const { run } = setup({ [MODEL]: [[...CUT_DRAFT, HANG]] });

    const events = await run({ signal: abort.signal }, (event) => {
      if (event.type === 'artifact-draft') {
        abort.abort();
      }
    });

    expect(events.map(({ type }) => type)).toEqual([
      'artifact-draft',
      'artifact-draft',
      'aborted',
    ]);
    expect(statusesOf(events)).toEqual([STREAMING, INCOMPLETE]);
  });
});

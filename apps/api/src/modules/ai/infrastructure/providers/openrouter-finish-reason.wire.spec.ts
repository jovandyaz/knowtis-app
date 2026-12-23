import { isStepCount, streamText, tool } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createMockConfig } from '../../testing/create-mock-config';
import { createTestChain } from '../../testing/create-test-chain';

const MODEL = 'openrouter:deepseek/deepseek-v3.2';
const TEXT_DELTA = { role: 'assistant', content: 'La respuesta empieza' };
const COMPLETE_CALL = '{"title":"Plan"}';
const CUT_CALL = '{"title":"Pl';

function toolDelta(args: string) {
  return {
    role: 'assistant',
    tool_calls: [
      {
        index: 0,
        id: 'call-1',
        type: 'function',
        function: { name: 'createNote', arguments: args },
      },
    ],
  };
}

/** Serves one chat stream; without a finish reason it ends as a cut upstream does. */
function serve(delta: object, finishReason?: string) {
  const chunk = (choice: object) =>
    `data: ${JSON.stringify({ id: 'gen-1', model: 'm', created: 1, choices: [{ index: 0, ...choice }] })}\n\n`;
  vi.stubGlobal(
    'fetch',
    async () =>
      new Response(
        chunk({ delta, finish_reason: null }) +
          (finishReason
            ? chunk({ delta: {}, finish_reason: finishReason })
            : ''),
        { headers: { 'Content-Type': 'text/event-stream' } }
      )
  );
}

async function runStep(byokKey?: string) {
  const { registry } = createTestChain(
    createMockConfig({ OPENROUTER_API_KEY: 'test-key' })
  );
  const createNote = vi.fn(async () => 'created');
  const result = streamText({
    model: registry.languageModel(MODEL, byokKey),
    prompt: 'hola',
    maxRetries: 0,
    stopWhen: isStepCount(1),
    onError: () => undefined,
    tools: {
      createNote: tool({
        inputSchema: z.object({ title: z.string().optional() }),
        execute: createNote,
      }),
    },
  });
  await result.consumeStream();
  return { finishReason: await result.finishReason, createNote };
}

describe('OpenRouter finish reasons', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe.each([
    { route: 'the platform key', byokKey: undefined },
    { route: "the caller's key", byokKey: 'user-key' },
  ])('with $route', ({ byokKey }) => {
    it('reports a stream cut after text as interrupted', async () => {
      serve(TEXT_DELTA);

      expect((await runStep(byokKey)).finishReason).toBe('interrupted');
    });

    it.each([COMPLETE_CALL, CUT_CALL])(
      'does not run the tool of a stream cut after the arguments %s',
      async (args) => {
        serve(toolDelta(args));

        const { finishReason, createNote } = await runStep(byokKey);

        expect(finishReason).toBe('interrupted');
        expect(createNote).not.toHaveBeenCalled();
      }
    );

    it.each([TEXT_DELTA, toolDelta(COMPLETE_CALL)])(
      'reports the finish reason error as an error and runs no tool',
      async (delta) => {
        serve(delta, 'error');

        const { finishReason, createNote } = await runStep(byokKey);

        expect(finishReason).toBe('error');
        expect(createNote).not.toHaveBeenCalled();
      }
    );

    it('still runs the tool of a finished step', async () => {
      serve(toolDelta(COMPLETE_CALL), 'tool_calls');

      const { finishReason, createNote } = await runStep(byokKey);

      expect(finishReason).toBe('tool-calls');
      expect(createNote).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['stop', 'stop'],
      ['length', 'length'],
      ['provider_specific', 'other'],
    ])('keeps %s as %s', async (raw, unified) => {
      serve(TEXT_DELTA, raw);

      expect((await runStep(byokKey)).finishReason).toBe(unified);
    });
  });
});

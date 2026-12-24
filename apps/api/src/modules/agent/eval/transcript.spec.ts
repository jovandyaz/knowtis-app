import { describe, expect, it } from 'vitest';

import { ARTIFACT_DRAFT_STATUS } from '@knowtis/shared-types';

import type { AgentEvent } from '../domain/agent-event';
import type { AgentMessage } from '../domain/agent-message';
import { drainEvents } from './transcript';

async function* scripted(events: AgentEvent[]): AsyncIterable<AgentEvent> {
  for (const e of events) {
    yield e;
  }
}

const USAGE = {
  inputTokens: 10,
  outputTokens: 5,
  model: 'anthropic:claude-sonnet-5',
};

describe('drainEvents', () => {
  it('concatenates chunk text and captures sources on done', async () => {
    const t = await drainEvents(
      scripted([
        { type: 'chunk', text: 'Hello ' },
        { type: 'chunk', text: 'world' },
        {
          type: 'done',
          usage: USAGE,
          sources: [{ id: 'n1', title: 'Note 1' }],
          webSources: [],
          stopReason: 'completed',
        },
      ])
    );

    expect(t.text).toBe('Hello world');
    expect(t.sources).toEqual([{ id: 'n1', title: 'Note 1' }]);
    expect(t.proposal).toBeNull();
    expect(t.error).toBeNull();
  });

  it('keeps the states of an HTML draft out of the text, as its step holds the draft', async () => {
    const t = await drainEvents(
      scripted([
        {
          type: 'artifact-draft',
          draft: {
            status: ARTIFACT_DRAFT_STATUS.INCOMPLETE,
            toolCallId: 'c1',
            title: 'Orbit',
            html: '<p>',
            tainted: false,
          },
        },
        { type: 'chunk', text: 'Done' },
      ])
    );

    expect(t).toMatchObject({ text: 'Done', steps: [] });
  });

  it('captures the served model from an aborted turn', async () => {
    const t = await drainEvents(scripted([{ type: 'aborted', usage: USAGE }]));

    expect(t.servedModel).toBe(USAGE.model);
  });

  it('captures the served model from an error turn that reports usage', async () => {
    const t = await drainEvents(
      scripted([
        {
          type: 'error',
          error: { code: 'AI_TIMEOUT', message: 'timed out' },
          usage: USAGE,
        },
      ])
    );

    expect(t.servedModel).toBe(USAGE.model);
  });

  it('keeps the turn usage from the terminal event', async () => {
    const t = await drainEvents(
      scripted([
        {
          type: 'done',
          usage: USAGE,
          sources: [],
          webSources: [],
          stopReason: 'completed',
        },
      ])
    );

    expect(t.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
  });

  it('keeps cache token counts when the terminal event reports them', async () => {
    const t = await drainEvents(
      scripted([
        {
          type: 'aborted',
          usage: { ...USAGE, cacheReadTokens: 3, cacheWriteTokens: 2 },
        },
      ])
    );

    expect(t.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 3,
      cacheWriteTokens: 2,
    });
  });

  it('keeps the usage of an errored turn when the event carries one', async () => {
    const t = await drainEvents(
      scripted([
        {
          type: 'error',
          error: { code: 'AI_TIMEOUT', message: 'timed out' },
          usage: USAGE,
        },
      ])
    );

    expect(t.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
  });

  it('reports no usage when the turn errored before any step', async () => {
    const t = await drainEvents(
      scripted([
        {
          type: 'error',
          error: { code: 'AI_PROVIDER_ERROR', message: 'boom' },
        },
      ])
    );

    expect(t.usage).toBeNull();
  });

  it('returns an empty transcript when the stream yields no events', async () => {
    const t = await drainEvents(scripted([]));

    expect(t).toEqual({
      text: '',
      proposal: null,
      sources: [],
      error: null,
      stopReason: null,
      servedModel: null,
      steps: [],
      usage: null,
    });
  });

  it('captures the stop reason and every step of a done turn in order', async () => {
    const firstStep: AgentMessage[] = [
      {
        role: 'assistant',
        content: '',
        parts: [
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'getNote',
            input: { id: 'n1' },
          },
        ],
      },
    ];
    const secondStep: AgentMessage[] = [
      {
        role: 'tool',
        content: '',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'getNote',
            output: 'body',
            outputType: 'text',
          },
        ],
      },
      { role: 'assistant', content: 'done' },
    ];
    const t = await drainEvents(
      scripted([
        { type: 'step', messages: firstStep },
        { type: 'chunk', text: 'x' },
        { type: 'step', messages: secondStep },
        {
          type: 'done',
          usage: USAGE,
          sources: [],
          webSources: [],
          stopReason: 'max_steps',
        },
      ])
    );

    expect(t.stopReason).toBe('max_steps');
    expect(t.steps).toEqual([firstStep, secondStep]);
  });

  it('leaves the stop reason null when the stream ends without a done event', async () => {
    const t = await drainEvents(
      scripted([
        { type: 'chunk', text: 'partial' },
        { type: 'aborted', usage: USAGE },
      ])
    );

    expect(t.stopReason).toBeNull();
    expect(t.text).toBe('partial');
  });

  it('captures a proposal kind and payload', async () => {
    const t = await drainEvents(
      scripted([
        {
          type: 'proposal',
          usage: USAGE,
          proposal: {
            id: 'p1',
            kind: 'update',
            summary: 'Rename',
            targetNoteId: 'n1',
            payload: { title: 'New title' },
          },
        },
      ])
    );

    expect(t.proposal).toEqual({
      kind: 'update',
      payload: { title: 'New title' },
    });
    expect(t.servedModel).toBe(USAGE.model);
  });

  it('normalizes an error event', async () => {
    const t = await drainEvents(
      scripted([
        {
          type: 'error',
          error: { code: 'AI_PROVIDER_ERROR', message: 'boom' },
        },
      ])
    );

    expect(t.error).toEqual({ code: 'AI_PROVIDER_ERROR', message: 'boom' });
  });

  it('ignores aborted events', async () => {
    const t = await drainEvents(
      scripted([
        { type: 'chunk', text: 'hi' },
        { type: 'aborted', usage: USAGE },
      ])
    );

    expect(t.text).toBe('hi');
    expect(t.proposal).toBeNull();
    expect(t.sources).toEqual([]);
    expect(t.error).toBeNull();
  });
});

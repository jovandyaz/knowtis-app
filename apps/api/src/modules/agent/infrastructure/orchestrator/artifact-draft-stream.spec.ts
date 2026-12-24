import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ARTIFACT_DRAFT_STATUS,
  type AgentArtifactDraft,
} from '@knowtis/shared-types';

import { ARTIFACT_DRAFT_TOOL } from '../../domain/artifact-draft';
import { classifyNoteStoreFailure } from '../tools/tool-execution.error';
import {
  ArtifactDraftStream,
  type DraftStreamPart,
} from './artifact-draft-stream';

const CALL_ID = 'tool_0';
const NOTE_ID = '8f14e45f-ceea-4671-9f1b-8f0c1c2d3e4f';
const DRAFT_ID = '0b8f7a54-3f0e-4c1d-9a63-6f1f0a4f2f10';
const INTERVAL_MS = 250;
const NEW_BYTES = 1024;
const INPUT = { noteId: NOTE_ID, title: 'Orbit', html: '<p>Orbit</p>' };
const HEAD = `{"noteId":"${NOTE_ID}","title":"Orbit","html":"`;
const COMPLETED = { completed: true, finishReason: 'tool-calls' };

const start = (id = CALL_ID, toolName = ARTIFACT_DRAFT_TOOL) =>
  ({ type: 'tool-input-start', id, toolName }) as DraftStreamPart;
const delta = (text: string, id = CALL_ID) =>
  ({ type: 'tool-input-delta', id, delta: text }) as DraftStreamPart;
const call = (input: unknown = INPUT, id = CALL_ID) =>
  ({
    type: 'tool-call',
    toolCallId: id,
    toolName: ARTIFACT_DRAFT_TOOL,
    input,
  }) as DraftStreamPart;
const invalidCall = (input: unknown) =>
  ({
    type: 'tool-call',
    toolCallId: CALL_ID,
    toolName: ARTIFACT_DRAFT_TOOL,
    input,
    invalid: true,
    dynamic: true,
  }) as DraftStreamPart;
const result = (output: unknown, id = CALL_ID) =>
  ({
    type: 'tool-result',
    toolCallId: id,
    toolName: ARTIFACT_DRAFT_TOOL,
    output,
  }) as DraftStreamPart;
const failure = (error: unknown) =>
  ({
    type: 'tool-error',
    toolCallId: CALL_ID,
    toolName: ARTIFACT_DRAFT_TOOL,
    error,
  }) as DraftStreamPart;
const drafted = (tainted = false) => ({
  draftId: DRAFT_ID,
  sizeBytes: 12,
  tainted,
});

async function feed(
  stream: ArtifactDraftStream,
  ...parts: DraftStreamPart[]
): Promise<AgentArtifactDraft[]> {
  const drafts: AgentArtifactDraft[] = [];
  for (const part of parts) {
    const draft = await stream.follow(part);
    if (draft) {
      drafts.push(draft);
    }
  }
  return drafts;
}

describe('ArtifactDraftStream while the model writes', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows the draft as soon as its whole title is written', async () => {
    const stream = new ArtifactDraftStream(false);

    expect(
      await feed(
        stream,
        start(),
        delta(`{"noteId":"${NOTE_ID}",`),
        delta('"title":"Or'),
        delta('bit"')
      )
    ).toEqual([
      {
        status: ARTIFACT_DRAFT_STATUS.STREAMING,
        toolCallId: CALL_ID,
        title: 'Orbit',
        html: '',
        tainted: false,
      },
    ]);
  });

  it('shows the draft as soon as any html is written, when that comes first', async () => {
    const stream = new ArtifactDraftStream(true);

    expect(
      await feed(stream, start(), delta('{"html":"'), delta('\\u003cp'))
    ).toEqual([
      {
        status: ARTIFACT_DRAFT_STATUS.STREAMING,
        toolCallId: CALL_ID,
        title: null,
        html: '<p',
        tainted: true,
      },
    ]);
  });

  it('then waits for both the interval and enough new input, and sends all the html so far', async () => {
    const stream = new ArtifactDraftStream(false);
    await feed(stream, start(), delta(HEAD));
    const chunk = 'a'.repeat(NEW_BYTES - 1);

    vi.setSystemTime(INTERVAL_MS - 1);
    expect(await feed(stream, delta(chunk), delta('bb'))).toEqual([]);

    vi.setSystemTime(INTERVAL_MS);
    expect(await feed(stream, delta('c'))).toMatchObject([
      { html: `${chunk}bbc` },
    ]);

    vi.setSystemTime(INTERVAL_MS * 10);
    expect(await feed(stream, delta(chunk))).toEqual([]);
    expect(await feed(stream, delta('d'))).toMatchObject([
      { html: `${chunk}bbc${chunk}d` },
    ]);
  });

  it('counts the new input in bytes, not characters', async () => {
    const stream = new ArtifactDraftStream(false);
    await feed(stream, start(), delta(HEAD));

    vi.setSystemTime(INTERVAL_MS);

    expect(await feed(stream, delta('é'.repeat(NEW_BYTES / 2)))).toHaveLength(
      1
    );
  });

  it('shows nothing rather than an empty draft while the input cannot be read', async () => {
    const stream = new ArtifactDraftStream(false);

    expect(
      await feed(stream, start(), delta('{"html":"<p>'), delta('\n'))
    ).toHaveLength(1);
    vi.setSystemTime(INTERVAL_MS);
    expect(await feed(stream, delta('a'.repeat(NEW_BYTES)))).toEqual([]);
  });

  it('ignores every other tool', async () => {
    const stream = new ArtifactDraftStream(false);

    expect(
      await feed(
        stream,
        start('other', 'proposeCreateNote'),
        delta(HEAD, 'other')
      )
    ).toEqual([]);
    expect(await stream.settle(COMPLETED)).toEqual([]);
  });
});

describe('ArtifactDraftStream once the call ends', () => {
  it('is ready with the id to save, the note and the exact html the tool measured', async () => {
    const stream = new ArtifactDraftStream(false);
    await feed(
      stream,
      start(),
      delta(JSON.stringify(INPUT)),
      call(),
      result(drafted(true))
    );

    expect(await stream.settle(COMPLETED)).toEqual([
      {
        status: ARTIFACT_DRAFT_STATUS.READY,
        toolCallId: CALL_ID,
        title: INPUT.title,
        html: INPUT.html,
        tainted: true,
        draftId: DRAFT_ID,
        noteId: NOTE_ID,
        sizeBytes: 12,
      },
    ]);
  });

  it('gives the whole draft when the provider streams no input', async () => {
    const stream = new ArtifactDraftStream(false);

    expect(await feed(stream, call(), result(drafted()))).toEqual([]);
    expect(await stream.settle(COMPLETED)).toMatchObject([
      { status: ARTIFACT_DRAFT_STATUS.READY, html: INPUT.html },
    ]);
  });

  it('is incomplete, never ready, when the step that drafted it was not kept', async () => {
    const stream = new ArtifactDraftStream(false);
    await feed(stream, call(), result(drafted()));

    expect(
      await stream.settle({ completed: false, finishReason: 'tool-calls' })
    ).toMatchObject([
      { status: ARTIFACT_DRAFT_STATUS.INCOMPLETE, html: INPUT.html },
    ]);
  });

  it('is rejected with the lint verdict the tool answered', async () => {
    const stream = new ArtifactDraftStream(false);
    const rejection = { code: 'external_url', detail: 'src="//a.example"' };
    await feed(stream, call(), result({ error: 'Nope', rejection }));

    expect(await stream.settle(COMPLETED)).toEqual([
      {
        status: ARTIFACT_DRAFT_STATUS.REJECTED,
        toolCallId: CALL_ID,
        title: INPUT.title,
        html: INPUT.html,
        tainted: false,
        message: 'Nope',
        rejection,
      },
    ]);
  });

  it('is rejected without a verdict when the refusal was not about the html', async () => {
    const stream = new ArtifactDraftStream(false);
    await feed(stream, call(), result({ error: 'Note not found' }));

    const [settled] = await stream.settle(COMPLETED);

    expect(settled).toMatchObject({
      status: ARTIFACT_DRAFT_STATUS.REJECTED,
      message: 'Note not found',
    });
    expect(settled).not.toHaveProperty('rejection');
  });

  it.each([
    [
      'our own message',
      classifyNoteStoreFailure(new Error('relation "notes" is gone')),
      'Note store request failed',
    ],
    [
      'no upstream detail',
      new Error('relation "notes" is gone'),
      'The draft could not be created.',
    ],
  ])(
    'is rejected with %s when the tool throws',
    async (_what, error, message) => {
      const stream = new ArtifactDraftStream(false);
      await feed(stream, call(), failure(error));

      expect(await stream.settle(COMPLETED)).toMatchObject([
        { status: ARTIFACT_DRAFT_STATUS.REJECTED, message },
      ]);
    }
  );

  it('is rejected when the input is whole but not what the tool accepts, without echoing it', async () => {
    const stream = new ArtifactDraftStream(false);
    const input = { ...INPUT, title: 'x'.repeat(121) };
    await feed(
      stream,
      start(),
      delta(JSON.stringify(input)),
      invalidCall(input),
      failure(`Invalid input: Value: ${JSON.stringify(input)}`)
    );

    expect(await stream.settle(COMPLETED)).toEqual([
      {
        status: ARTIFACT_DRAFT_STATUS.REJECTED,
        toolCallId: CALL_ID,
        title: input.title,
        html: INPUT.html,
        tainted: false,
        message: 'The draft did not match what the tool accepts.',
      },
    ]);
  });

  it.each([
    ['its call never arrived', []],
    [
      'its call arrived as unparsable text',
      [invalidCall(`${HEAD}<p>Or`), failure('Invalid input')],
    ],
    [
      'its call arrived emptied by the provider',
      [invalidCall({}), failure('Invalid input')],
    ],
  ])(
    'is incomplete with what was written when the input was cut and %s',
    async (_what, tail) => {
      const stream = new ArtifactDraftStream(false);
      await feed(stream, start(), delta(`${HEAD}<p>Or`), ...tail);

      expect(await stream.settle(COMPLETED)).toEqual([
        {
          status: ARTIFACT_DRAFT_STATUS.INCOMPLETE,
          toolCallId: CALL_ID,
          title: 'Orbit',
          html: '<p>Or',
          tainted: false,
        },
      ]);
    }
  );

  it('is incomplete when the token cap closed an input the tool cannot accept', async () => {
    const stream = new ArtifactDraftStream(false);
    const input = { noteId: NOTE_ID, title: 'Orbit' };
    await feed(stream, invalidCall(input), failure('Invalid input'));

    expect(
      await stream.settle({ completed: true, finishReason: 'length' })
    ).toMatchObject([
      { status: ARTIFACT_DRAFT_STATUS.INCOMPLETE, title: 'Orbit', html: '' },
    ]);
  });

  it('is incomplete when a whole call was never run', async () => {
    const stream = new ArtifactDraftStream(false);
    await feed(stream, call());

    expect(
      await stream.settle({ completed: true, finishReason: 'length' })
    ).toMatchObject([
      { status: ARTIFACT_DRAFT_STATUS.INCOMPLETE, html: INPUT.html },
    ]);
  });

  it('is incomplete when the answer names no draft to save', async () => {
    const stream = new ArtifactDraftStream(false);
    await feed(stream, call(), result({ ok: true }));

    expect(await stream.settle(COMPLETED)).toMatchObject([
      { status: ARTIFACT_DRAFT_STATUS.INCOMPLETE, html: INPUT.html },
    ]);
  });

  it('settles each parallel call once, with its own html', async () => {
    const stream = new ArtifactDraftStream(false);
    const second = { ...INPUT, html: '<p>Tides</p>' };
    await feed(
      stream,
      call(INPUT, 'a'),
      call(second, 'b'),
      result({ error: 'Already drafted' }, 'b'),
      result(drafted(), 'a')
    );

    expect(await stream.settle(COMPLETED)).toMatchObject([
      {
        toolCallId: 'a',
        status: ARTIFACT_DRAFT_STATUS.READY,
        html: INPUT.html,
      },
      {
        toolCallId: 'b',
        status: ARTIFACT_DRAFT_STATUS.REJECTED,
        html: second.html,
      },
    ]);
  });
});

import { randomUUID } from 'node:crypto';

import { inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { conversationMessages, conversations } from '../../../../database';
import { DB_AVAILABLE } from '../../../../test-support/database';
import {
  createSharingFixture,
  type SharingFixture,
} from '../../../notes/__tests__/sharing.fixture';
import type { AgentMessagePart } from '../../domain/agent-message';
import { ARTIFACT_DRAFT_TOOL } from '../../domain/artifact-draft';
import {
  NOTE_UNAVAILABLE_INPUT,
  NOTE_UNAVAILABLE_OUTPUT,
} from '../../domain/tool-result-notes';
import { MessagePartsDraftReader } from './message-parts-draft.reader';

type Row = Omit<typeof conversationMessages.$inferInsert, 'conversationId'>;

const MODEL = 'openrouter:test/served';
const CALL_ID = 'tool_0';
const NOTE_ID = '8f14e45f-ceea-4671-9f1b-8f0c1c2d3e4f';
const INPUT = { noteId: NOTE_ID, title: 'Orbit', html: '<p>Órbita 🚀</p>' };

const call = (
  input: unknown = INPUT,
  toolCallId = CALL_ID,
  toolName: string = ARTIFACT_DRAFT_TOOL
): AgentMessagePart => ({ type: 'tool-call', toolCallId, toolName, input });

const result = (
  output: unknown,
  toolCallId = CALL_ID,
  toolName: string = ARTIFACT_DRAFT_TOOL
): AgentMessagePart => ({
  type: 'tool-result',
  toolCallId,
  toolName,
  output,
  outputType: 'json',
});

const accepted = (draftId: string, tainted: unknown = false) => ({
  draftId,
  sizeBytes: 21,
  tainted,
});

const assistant = (
  turnId: string,
  parts: AgentMessagePart[],
  extra: Partial<Row> = {}
): Row => ({
  role: 'assistant',
  content: '',
  turnId,
  parts: { v: 1, parts },
  ...extra,
});

const tools = (turnId: string, ...parts: AgentMessagePart[]): Row => ({
  role: 'tool',
  content: '',
  turnId,
  parts: { v: 1, parts },
});

const closing = (turnId: string, extra: Partial<Row> = {}): Row => ({
  role: 'assistant',
  content: 'Listo',
  turnId,
  stopReason: 'completed',
  model: MODEL,
  ...extra,
});

describe.runIf(DB_AVAILABLE)('MessagePartsDraftReader', () => {
  let f: SharingFixture;
  let reader: MessagePartsDraftReader;
  const created: string[] = [];

  async function store(...rows: Row[]): Promise<string> {
    const conversationId = randomUUID();
    await f.db
      .insert(conversations)
      .values({ id: conversationId, userId: f.ids.owner });
    created.push(conversationId);
    for (const row of rows) {
      await f.db
        .insert(conversationMessages)
        .values({ ...row, conversationId });
    }
    return conversationId;
  }

  const find = (conversationId: string, draftId: string) =>
    reader.findDraft(f.ids.owner, conversationId, draftId);

  beforeAll(async () => {
    f = await createSharingFixture();
    reader = new MessagePartsDraftReader(f.db);
  });

  afterAll(async () => {
    if (created.length > 0) {
      await f.db
        .delete(conversations)
        .where(inArray(conversations.id, created));
    }
    await f?.close();
  });

  it('answers what the model wrote, with the taint, turn and model of its turn', async () => {
    const [turnId, draftId] = [randomUUID(), randomUUID()];
    const conversationId = await store(
      { role: 'user', content: 'dibuja', turnId },
      assistant(turnId, [{ type: 'text', text: 'Va' }, call()]),
      tools(turnId, result(accepted(draftId, true))),
      closing(turnId)
    );

    expect(await find(conversationId, draftId)).toEqual({
      ...INPUT,
      tainted: true,
      model: MODEL,
      turnId,
    });
    expect(await find(conversationId, draftId.toUpperCase())).not.toBeNull();
  });

  it('answers nothing to another user, from another conversation or for another draft', async () => {
    const [turnId, draftId] = [randomUUID(), randomUUID()];
    const rows = [
      assistant(turnId, [call()]),
      tools(turnId, result(accepted(draftId))),
      closing(turnId),
    ];
    const conversationId = await store(...rows);
    const other = await store(closing(turnId));

    expect(await find(conversationId, draftId)).not.toBeNull();
    expect(
      await reader.findDraft(f.ids.editor, conversationId, draftId)
    ).toBeNull();
    expect(await find(other, draftId)).toBeNull();
    expect(await find(conversationId, randomUUID())).toBeNull();
  });

  it('pairs each draft with its own call when the provider reuses call ids', async () => {
    const [first, second] = [randomUUID(), randomUUID()];
    const [oldDraft, newDraft] = [randomUUID(), randomUUID()];
    const old = { ...INPUT, html: '<p>old</p>' };
    const refused = { ...INPUT, html: '<base href="/x">' };
    const conversationId = await store(
      assistant(first, [call(old)]),
      tools(first, result(accepted(oldDraft))),
      closing(first, { model: 'openrouter:test/old' }),
      assistant(second, [call(refused)]),
      tools(second, result({ error: 'rejected' })),
      assistant(second, [call(), call({}, 'other', 'searchNotes')]),
      tools(
        second,
        result({ hits: [] }, 'other', 'searchNotes'),
        result(accepted(newDraft))
      ),
      closing(second)
    );

    expect(await find(conversationId, oldDraft)).toMatchObject({
      html: old.html,
      turnId: first,
      model: 'openrouter:test/old',
    });
    expect(await find(conversationId, newDraft)).toMatchObject({
      html: INPUT.html,
      turnId: second,
      model: MODEL,
    });
  });

  it('keeps the accepted draft when a later call of its turn reuses the id', async () => {
    const [turnId, draftId] = [randomUUID(), randomUUID()];
    const conversationId = await store(
      assistant(turnId, [call()]),
      tools(turnId, result(accepted(draftId))),
      assistant(turnId, [call({ ...INPUT, html: '<p>second</p>' })]),
      tools(turnId, result({ error: 'already drafted' })),
      closing(turnId)
    );

    expect(await find(conversationId, draftId)).toMatchObject({
      html: INPUT.html,
    });
  });

  it('never takes the call of another tool or another turn for the call of a draft', async () => {
    const [first, second] = [randomUUID(), randomUUID()];
    const draftId = randomUUID();
    const conversationId = await store(
      assistant(first, [call()]),
      closing(first),
      assistant(second, [call(INPUT, CALL_ID, 'proposeCreateNote')]),
      tools(second, result(accepted(draftId))),
      closing(second)
    );

    expect(await find(conversationId, draftId)).toBeNull();
  });

  it('never takes an id another tool answered for a draft', async () => {
    const [turnId, draftId] = [randomUUID(), randomUUID()];
    const conversationId = await store(
      assistant(turnId, [call(INPUT, CALL_ID, 'webFetch')]),
      tools(turnId, result(accepted(draftId), CALL_ID, 'webFetch')),
      closing(turnId)
    );

    expect(await find(conversationId, draftId)).toBeNull();
  });

  it('takes the model from the leg that drafted, not from the one that resumed the turn', async () => {
    const [turnId, draftId] = [randomUUID(), randomUUID()];
    const conversationId = await store(
      assistant(turnId, [call()]),
      tools(turnId, result(accepted(draftId))),
      closing(turnId),
      closing(turnId, { model: 'openrouter:test/resumed' })
    );

    expect(await find(conversationId, draftId)).toMatchObject({ model: MODEL });
  });

  it('still answers a draft of a turn that was aborted, whose model is unknown', async () => {
    const [turnId, draftId] = [randomUUID(), randomUUID()];
    const conversationId = await store(
      assistant(turnId, [call()]),
      tools(turnId, result(accepted(draftId))),
      closing(turnId, { stopReason: 'aborted', model: null, content: '' })
    );

    expect(await find(conversationId, draftId)).toMatchObject({
      html: INPUT.html,
      model: null,
      turnId,
    });
  });

  it('never borrows the model of another turn', async () => {
    const [turnId, draftId] = [randomUUID(), randomUUID()];
    const conversationId = await store(
      assistant(turnId, [call()]),
      tools(turnId, result(accepted(draftId))),
      closing(randomUUID())
    );

    expect(await find(conversationId, draftId)).toMatchObject({
      html: INPUT.html,
      model: null,
    });
  });

  it.each([
    ['is missing', { sizeBytes: 21 }],
    ['is not a boolean', { sizeBytes: 21, tainted: 'no' }],
  ])('counts a draft as tainted when its taint %s', async (_what, output) => {
    const [turnId, draftId] = [randomUUID(), randomUUID()];
    const conversationId = await store(
      assistant(turnId, [call()]),
      tools(turnId, result({ ...output, draftId })),
      closing(turnId)
    );

    expect(await find(conversationId, draftId)).toMatchObject({
      tainted: true,
    });
  });

  it.each([
    ['a redacted call', NOTE_UNAVAILABLE_INPUT],
    ['a call without html', { noteId: NOTE_ID, title: 'Orbit' }],
    ['a call that is not an object', 'html'],
  ])('answers nothing for %s', async (_what, input) => {
    const [turnId, draftId] = [randomUUID(), randomUUID()];
    const conversationId = await store(
      assistant(turnId, [call(input)]),
      tools(turnId, result(accepted(draftId))),
      closing(turnId)
    );

    expect(await find(conversationId, draftId)).toBeNull();
  });

  it('answers nothing for rows of another parts version, a redacted result or a repeated call id', async () => {
    const [turnId, draftId] = [randomUUID(), randomUUID()];
    const unknownVersion = { v: 2, parts: [call()] } as never;
    const answer = tools(turnId, result(accepted(draftId)));

    for (const rows of [
      [assistant(turnId, [], { parts: unknownVersion }), answer],
      [
        assistant(turnId, [call()]),
        tools(turnId, result(NOTE_UNAVAILABLE_OUTPUT)),
      ],
      [assistant(turnId, [call(), call({ ...INPUT, html: 'b' })]), answer],
      [answer],
    ]) {
      const conversationId = await store(...rows, closing(turnId));
      expect(await find(conversationId, draftId)).toBeNull();
    }
  });

  it('answers the note id in one spelling, however the model wrote it', async () => {
    const [turnId, draftId] = [randomUUID(), randomUUID()];
    const conversationId = await store(
      assistant(turnId, [call({ ...INPUT, noteId: NOTE_ID.toUpperCase() })]),
      tools(turnId, result(accepted(draftId))),
      closing(turnId)
    );

    expect(await find(conversationId, draftId)).toMatchObject({
      noteId: NOTE_ID,
    });
  });
});

import { describe, expect, it } from 'vitest';

import type { AgentMessagePart, AgentRole } from './agent-message';
import { ARTIFACT_DRAFT_TOOL } from './artifact-draft';
import type { ConversationMessageRow } from './ports/conversation.repository';
import {
  NOTE_UNAVAILABLE_INPUT,
  NOTE_UNAVAILABLE_OUTPUT,
  noteIdsInToolParts,
  notesInToolOutput,
  redactUnreadableToolParts,
} from './tool-result-notes';

const call = (
  toolCallId: string,
  toolName: string,
  input: unknown
): AgentMessagePart => ({ type: 'tool-call', toolCallId, toolName, input });

const result = (
  toolCallId: string,
  toolName: string,
  output: unknown
): AgentMessagePart => ({
  type: 'tool-result',
  toolCallId,
  toolName,
  output,
  outputType: 'json',
});

const redactedCall = (toolCallId: string, toolName: string): AgentMessagePart =>
  call(toolCallId, toolName, NOTE_UNAVAILABLE_INPUT);

const redacted = (toolCallId: string, toolName: string): AgentMessagePart => ({
  type: 'tool-result',
  toolCallId,
  toolName,
  output: NOTE_UNAVAILABLE_OUTPUT,
  outputType: 'json',
});

const row = (
  role: AgentRole,
  parts: AgentMessagePart[] | null,
  turnId: string
): ConversationMessageRow => ({
  role,
  content: '',
  sources: [],
  parts,
  stopReason: null,
  turnId,
  kind: null,
  model: null,
});

const legEnd = (turnId: string): ConversationMessageRow => ({
  ...row('assistant', null, turnId),
  stopReason: 'completed',
});

const rowsOf = (
  calls: AgentMessagePart[],
  results: AgentMessagePart[],
  turnId = 't1'
): ConversationMessageRow[] => [
  row('user', null, turnId),
  row('assistant', calls, turnId),
  row('tool', results, turnId),
];

const note = (id: string) => ({ id, title: `title-${id}` });

describe('notesInToolOutput', () => {
  const entry = (id: string) => ({ id, title: `title-${id}` });

  it('reads the notes out of a searchNotes result', () => {
    expect(notesInToolOutput({ hits: [entry('a'), entry('b')] })).toEqual([
      entry('a'),
      entry('b'),
    ]);
  });

  it('treats notes pending indexing as notes too', () => {
    expect(
      notesInToolOutput({ hits: [], unindexed: [entry('fresh')] })
    ).toEqual([entry('fresh')]);
  });

  it('reads the bare array listRecentNotes returns', () => {
    expect(notesInToolOutput([entry('recent')])).toEqual([entry('recent')]);
  });

  it('reads a single-object result such as getNote', () => {
    expect(notesInToolOutput(entry('one'))).toEqual([entry('one')]);
  });

  it('ignores an output that carries no note', () => {
    expect(notesInToolOutput({ total: 3, owned: 3 })).toEqual([]);
  });
});

describe('noteIdsInToolParts', () => {
  it('names the notes a result depends on through its call argument and its output, once each', () => {
    const rows = rowsOf(
      [
        call('c1', 'getNote', { noteId: 'a' }),
        call('c2', 'searchNotes', { query: 'q' }),
        call('c3', 'listRecentNotes', { limit: 5 }),
      ],
      [
        result('c1', 'getNote', { error: 'Note not found or not accessible.' }),
        result('c2', 'searchNotes', {
          hits: [note('b')],
          unindexed: [note('a')],
        }),
        result('c3', 'listRecentNotes', [note('c')]),
      ]
    );

    expect(noteIdsInToolParts(rows)).toEqual(['a', 'b', 'c']);
  });

  it('names every note in lowercase, however the id was written', () => {
    const rows = rowsOf(
      [call('c1', 'getNote', { noteId: 'ABC' })],
      [result('c1', 'getNote', { id: 'ABC', title: 'Upper' })]
    );

    expect(noteIdsInToolParts(rows)).toEqual(['abc']);
  });

  it('names the note a call was given even when its result is not in the window, so its input can be redacted', () => {
    const rows = rowsOf([call('c1', 'getNote', { noteId: 'a' })], []);

    expect(noteIdsInToolParts(rows)).toEqual(['a']);
  });
});

describe('redactUnreadableToolParts', () => {
  it('redacts a getNote result by the note its call asked for', () => {
    const rows = rowsOf(
      [call('c1', 'getNote', { noteId: 'a' })],
      [result('c1', 'getNote', { error: 'Note not found or not accessible.' })]
    );

    const redactedRows = redactUnreadableToolParts(rows, new Set());

    expect(redactedRows[1].parts).toEqual([redactedCall('c1', 'getNote')]);
    expect(redactedRows[2].parts).toEqual([redacted('c1', 'getNote')]);
  });

  it('redacts a listing as soon as one of its notes is unreadable', () => {
    const rows = rowsOf(
      [call('c1', 'listRecentNotes', { limit: 5 })],
      [result('c1', 'listRecentNotes', [note('a'), note('b')])]
    );

    expect(redactUnreadableToolParts(rows, new Set(['a']))[2].parts).toEqual([
      redacted('c1', 'listRecentNotes'),
    ]);
    expect(
      redactUnreadableToolParts(rows, new Set(['a', 'b']))[2].parts
    ).toEqual(rows[2].parts);
  });

  it('leaves a result that names no note untouched', () => {
    const rows = rowsOf(
      [call('c1', 'getNotesOverview', {})],
      [result('c1', 'getNotesOverview', { total: 3, owned: 3 })]
    );

    expect(redactUnreadableToolParts(rows, new Set())).toEqual(rows);
  });

  it('matches note ids without regard to case', () => {
    const rows = rowsOf(
      [call('c1', 'getNote', { noteId: 'ABC' })],
      [result('c1', 'getNote', { id: 'ABC', title: 'Upper' })]
    );

    expect(redactUnreadableToolParts(rows, new Set(['abc']))).toEqual(rows);
    expect(redactUnreadableToolParts(rows, new Set(['ABC']))).toEqual(rows);
  });

  it('pairs a reused call id only with the call of its own turn', () => {
    const rows = [
      ...rowsOf(
        [call('tool_0', 'getNote', { noteId: 'lost' })],
        [result('tool_0', 'getNote', { error: 'gone' })],
        't1'
      ),
      ...rowsOf(
        [call('tool_0', 'listRecentNotes', { limit: 5 })],
        [result('tool_0', 'listRecentNotes', [note('kept')])],
        't3'
      ),
    ];

    const redactedRows = redactUnreadableToolParts(rows, new Set(['kept']));

    expect(redactedRows[2].parts).toEqual([redacted('tool_0', 'getNote')]);
    expect(redactedRows[5].parts).toEqual(rows[5].parts);
  });

  it('checks each result against every call of its turn that shares its id, so a collision over-redacts', () => {
    const rows = rowsOf(
      [
        call('dup', 'getNote', { noteId: 'lost' }),
        call('dup', 'getNote', { noteId: 'kept' }),
      ],
      [result('dup', 'getNote', note('kept'))]
    );

    expect(redactUnreadableToolParts(rows, new Set(['kept']))[2].parts).toEqual(
      [redacted('dup', 'getNote')]
    );
  });

  it('replaces the input of a call on an unreadable note, which may quote it, and keeps the call paired with its result', () => {
    const rows = rowsOf(
      [
        call('c1', 'proposeEditNote', {
          noteId: 'lost',
          edits: [{ oldText: 'the secret paragraph', newText: 'x' }],
        }),
        call('c2', 'proposeUpdateNote', {
          noteId: 'kept',
          contentMarkdown: 'the whole body',
        }),
      ],
      [
        result('c1', 'proposeEditNote', { ok: true }),
        result('c2', 'proposeUpdateNote', { ok: true }),
      ]
    );

    const redactedRows = redactUnreadableToolParts(rows, new Set(['kept']));

    expect(redactedRows[1].parts).toEqual([
      redactedCall('c1', 'proposeEditNote'),
      rows[1].parts?.[1],
    ]);
    expect(redactedRows[2].parts).toEqual([
      redacted('c1', 'proposeEditNote'),
      rows[2].parts?.[1],
    ]);
  });

  it('hides an HTML draft, which may quote its note, once that note is unreadable', () => {
    const rows = rowsOf(
      [
        call('c1', ARTIFACT_DRAFT_TOOL, {
          noteId: 'lost',
          title: 'The secret plan',
          html: '<p>the secret paragraph</p>',
        }),
      ],
      [
        result('c1', ARTIFACT_DRAFT_TOOL, {
          draftId: 'd1',
          sizeBytes: 27,
          tainted: false,
        }),
      ]
    );

    expect(redactUnreadableToolParts(rows, new Set(['lost']))).toEqual(rows);
    const redactedRows = redactUnreadableToolParts(rows, new Set());

    expect(redactedRows[1].parts).toEqual([
      redactedCall('c1', ARTIFACT_DRAFT_TOOL),
    ]);
    expect(redactedRows[2].parts).toEqual([
      redacted('c1', ARTIFACT_DRAFT_TOOL),
    ]);
  });

  it('pairs a call id reused by the resumed leg of a turn only with the call of its own leg', () => {
    const rows = [
      row('user', null, 't1'),
      row('assistant', [call('tool_0', 'getNote', { noteId: 'lost' })], 't1'),
      row('tool', [result('tool_0', 'getNote', { error: 'gone' })], 't1'),
      legEnd('t1'),
      row('assistant', [call('tool_0', 'getNote', { noteId: 'kept' })], 't1'),
      row('tool', [result('tool_0', 'getNote', note('kept'))], 't1'),
      legEnd('t1'),
    ];

    const redactedRows = redactUnreadableToolParts(rows, new Set(['kept']));

    expect(redactedRows[2].parts).toEqual([redacted('tool_0', 'getNote')]);
    expect(redactedRows[4].parts).toEqual(rows[4].parts);
    expect(redactedRows[5].parts).toEqual(rows[5].parts);
  });
});

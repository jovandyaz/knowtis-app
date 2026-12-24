import { Logger } from '@nestjs/common';
import { asSchema } from 'ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FEATURE_FLAG_KEYS,
  HTML_ARTIFACT_MAX_BYTES,
} from '@knowtis/shared-types';

import type { FeatureFlagsService } from '../../../feature-flags/feature-flags.service';
import { AgentErrors } from '../../domain/agent-errors';
import { ARTIFACT_DRAFT_TOOL } from '../../domain/artifact-draft';
import type { RetrievalPort } from '../../domain/ports/retrieval.port';
import { createToolContext } from '../../testing/create-tool-context';
import { ForeignContentTracker } from '../orchestrator/foreign-content-tracker';
import type { AgentToolContext } from './agent-tool';
import { ArtifactToolGroup } from './artifact.tool-group';
import { ToolExecutionError } from './tool-execution.error';

const NOTE_ID = '11111111-1111-4111-8111-111111111601';
const TITLE = 'Quarterly budget sentinel-title';
const HTML =
  '<!doctype html><html lang="en"><title>Budget</title><p>sentinel-html</p></html>';
const EXTERNAL_IMAGE =
  '<p>sentinel-html</p><img src="https://evil.test/a.png">';
const UUID = expect.stringMatching(/^[0-9a-f-]{36}$/);

const isEnabled = vi.fn();
const getBody = vi.fn();
const group = new ArtifactToolGroup(
  { isEnabled } as unknown as FeatureFlagsService,
  { getBody } as unknown as RetrievalPort
);

function draft(ctx: AgentToolContext, input: object = {}, toolCallId = 'c1') {
  const tool = group.build(ctx)[ARTIFACT_DRAFT_TOOL] as {
    execute: (input: unknown, options: unknown) => Promise<unknown>;
  };
  return tool.execute(
    { noteId: NOTE_ID, title: TITLE, html: HTML, ...input },
    { toolCallId }
  );
}

let log: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;

const logged = () => [...log.mock.calls, ...warn.mock.calls].flat();

beforeEach(() => {
  isEnabled.mockReset().mockResolvedValue(true);
  getBody.mockReset().mockResolvedValue({ title: 'Budget', html: '' });
  log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ArtifactToolGroup availability', () => {
  it('follows the html_artifacts flag in the full phase', async () => {
    expect(await group.availableIn('full')).toBe(true);
    expect(isEnabled).toHaveBeenCalledExactlyOnceWith(
      FEATURE_FLAG_KEYS.HTML_ARTIFACTS
    );

    isEnabled.mockResolvedValue(false);
    expect(await group.availableIn('full')).toBe(false);
  });

  it('is never available on a resume leg, without asking for the flag', async () => {
    expect(await group.availableIn('readonly')).toBe(false);
    expect(isEnabled).not.toHaveBeenCalled();
  });

  it('is absent, and says so in the log, when the flag cannot be read', async () => {
    isEnabled.mockRejectedValue(new Error('flag store down'));

    expect(await group.availableIn('full')).toBe(false);
    expect(warn).toHaveBeenCalledWith({
      event: 'agent.artifact.flag_unavailable',
      error: 'flag store down',
    });
  });
});

describe('draftHtmlArtifact', () => {
  it('accepts an html of any length, so the validator is what refuses an oversized one', async () => {
    const { inputSchema } =
      group.build(createToolContext())[ARTIFACT_DRAFT_TOOL];
    const { properties } = (await asSchema(inputSchema).jsonSchema) as {
      properties: Record<string, object>;
    };

    expect(properties.html).not.toHaveProperty('maxLength');
    expect(properties.title).toMatchObject({ minLength: 1, maxLength: 120 });
    expect(properties.noteId).toMatchObject({ format: 'uuid' });
  });

  it('answers the draft id and size of an accepted document, never its html', async () => {
    const output = await draft(createToolContext());

    expect(output).toEqual({
      draftId: UUID,
      sizeBytes: Buffer.byteLength(HTML),
      tainted: false,
    });
    expect(getBody).toHaveBeenCalledWith('u1', NOTE_ID);
  });

  it('marks a draft tainted by what the run had read when the call ran', async () => {
    const foreignContent = new ForeignContentTracker({ messages: [] });
    const ctx = createToolContext({ foreignContent });
    foreignContent.recordStep([
      {
        role: 'tool',
        content: '',
        parts: [
          {
            type: 'tool-result',
            toolCallId: 'w1',
            toolName: 'webFetch',
            output: {},
            outputType: 'json',
          },
        ],
      },
    ]);

    expect(await draft(ctx)).toMatchObject({ tainted: true });
  });

  it('refuses a note the user cannot read exactly as one that does not exist', async () => {
    getBody.mockResolvedValue(null);
    const ctx = createToolContext();

    expect(await draft(ctx)).toEqual({
      error: AgentErrors.noteNotFound(NOTE_ID).message,
    });
    getBody.mockResolvedValue({ title: 'Budget', html: '' });
    expect(await draft(ctx)).toHaveProperty('draftId');
  });

  it('reports a note store failure with our own message', async () => {
    getBody.mockRejectedValue(new Error('select secret'));

    await expect(draft(createToolContext())).rejects.toEqual(
      expect.objectContaining({
        name: ToolExecutionError.name,
        message: 'Note store request failed',
      })
    );
  });

  it('tells the model why a document was rejected and lets it try again in the same turn', async () => {
    const ctx = createToolContext();

    const rejected = await draft(ctx, { html: EXTERNAL_IMAGE });

    expect(rejected).toEqual({
      error: expect.stringMatching(
        /external_url.*https:\/\/evil\.test\/a\.png/
      ),
      rejection: {
        code: 'external_url',
        detail: expect.stringContaining('https://evil.test/a.png'),
      },
    });
    expect(await draft(ctx, {}, 'c2')).toHaveProperty('draftId');
  });

  it('rejects an oversized document by its size', async () => {
    const html = `<p>${'a'.repeat(HTML_ARTIFACT_MAX_BYTES)}</p>`;

    expect(await draft(createToolContext(), { html })).toMatchObject({
      rejection: { code: 'too_large' },
    });
  });

  it('accepts one draft per turn', async () => {
    const ctx = createToolContext();
    await draft(ctx);

    expect(await draft(ctx, {}, 'c2')).toEqual({
      error: AgentErrors.artifactAlreadyDrafted().message,
    });
  });

  it('accepts exactly one of two drafts written in parallel', async () => {
    const ctx = createToolContext();

    const outputs = await Promise.all([
      draft(ctx),
      draft(ctx, { html: '<p>Other</p>' }, 'c2'),
    ]);

    expect(
      outputs.filter((output) => 'draftId' in Object(output))
    ).toHaveLength(1);
    expect(outputs).toContainEqual({
      error: AgentErrors.artifactAlreadyDrafted().message,
    });
  });

  it('logs ids, size, code and taint, never the title or the html', async () => {
    const ctx = createToolContext();
    await draft(ctx, { html: EXTERNAL_IMAGE });
    await draft(ctx, {}, 'c2');
    await draft(ctx, {}, 'c3');
    getBody.mockResolvedValue(null);
    await draft(createToolContext(), {}, 'c4');

    const common = { userId: 'u1', noteId: NOTE_ID, tainted: false };
    expect(warn.mock.calls.flat()).toEqual([
      {
        event: 'agent.artifact.rejected',
        ...common,
        toolCallId: 'c1',
        code: 'external_url',
        sizeBytes: Buffer.byteLength(EXTERNAL_IMAGE),
      },
      {
        event: 'agent.artifact.rejected',
        ...common,
        toolCallId: 'c3',
        code: 'AGENT_ARTIFACT_ALREADY_DRAFTED',
        sizeBytes: Buffer.byteLength(HTML),
      },
      {
        event: 'agent.artifact.rejected',
        ...common,
        toolCallId: 'c4',
        code: 'AGENT_NOTE_NOT_FOUND',
        sizeBytes: Buffer.byteLength(HTML),
      },
    ]);
    expect(log.mock.calls.flat()).toEqual([
      {
        event: 'agent.artifact.drafted',
        ...common,
        toolCallId: 'c2',
        draftId: UUID,
        sizeBytes: Buffer.byteLength(HTML),
      },
    ]);
    expect(JSON.stringify(logged())).not.toMatch(/sentinel|evil\.test/);
  });
});

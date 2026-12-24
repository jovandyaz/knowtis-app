import { JwtAuthGuard } from '@jovandyaz/auth-nestjs';
import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { err, ok } from 'neverthrow';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { FEATURE_FLAG_KEYS } from '@knowtis/shared-types';

import { createValidationPipe } from '../../config/validation-pipe';
import { FeatureFlagsService } from '../feature-flags/feature-flags.service';
import { SaveHtmlArtifactHandler } from './application/commands/save-html-artifact.handler';
import { SetCurrentHtmlVersionHandler } from './application/commands/set-current-html-version.handler';
import { GetHtmlArtifactVersionHandler } from './application/queries/get-html-artifact-version.handler';
import { ArtifactErrors } from './domain/errors/artifact.errors';
import { HtmlArtifactsController } from './html-artifacts.controller';

const USER_ID = 'user-1';
const NOTE_ID = '11111111-1111-4111-8111-111111111511';
const ARTIFACT_ID = '11111111-1111-4111-8111-111111111512';
const DRAFT = {
  conversationId: '11111111-1111-4111-8111-111111111513',
  draftId: '11111111-1111-4111-8111-111111111514',
};
const SAVED = { artifactId: ARTIFACT_ID, version: 1 };

describe('HtmlArtifactsController over HTTP', () => {
  const save = { execute: vi.fn() };
  const setCurrent = { execute: vi.fn() };
  const versions = { execute: vi.fn(), list: vi.fn() };
  const flags = { isEnabled: vi.fn() };
  let app: INestApplication;
  let base: string;

  const request = (method: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
    });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [HtmlArtifactsController],
      providers: [
        { provide: SaveHtmlArtifactHandler, useValue: save },
        { provide: SetCurrentHtmlVersionHandler, useValue: setCurrent },
        { provide: GetHtmlArtifactVersionHandler, useValue: versions },
        { provide: FeatureFlagsService, useValue: flags },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (context: ExecutionContext) => {
          context.switchToHttp().getRequest().user = { id: USER_ID };
          return true;
        },
      })
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(createValidationPipe());
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });

  beforeEach(() => {
    vi.resetAllMocks();
    flags.isEnabled.mockResolvedValue(true);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('saves a draft as the signed-in user, on a note or an artifact', async () => {
    save.execute.mockResolvedValue(ok(SAVED));

    const created = await request(
      'POST',
      `/notes/${NOTE_ID}/artifacts/html`,
      DRAFT
    );
    await request('POST', `/artifacts/${ARTIFACT_ID}/versions`, DRAFT);

    expect(created.status).toBe(201);
    expect(await created.json()).toEqual(SAVED);
    expect(save.execute.mock.calls).toEqual([
      [{ userId: USER_ID, noteId: NOTE_ID, ...DRAFT }],
      [{ userId: USER_ID, artifactId: ARTIFACT_ID, ...DRAFT }],
    ]);
  });

  it.each([
    { html: '<p>forged</p>' },
    { tainted: false },
    { model: 'x' },
    { toolCallId: 'call-1' },
  ])('refuses a body that tries to set %o', async (forged) => {
    const response = await request('POST', `/notes/${NOTE_ID}/artifacts/html`, {
      ...DRAFT,
      ...forged,
    });

    expect(response.status).toBe(400);
    expect(save.execute).not.toHaveBeenCalled();
  });

  it.each([
    [ArtifactErrors.draftNotFound(DRAFT.draftId), 404],
    [ArtifactErrors.noteNotFound(NOTE_ID), 404],
    [ArtifactErrors.htmlRejected('too big'), 422],
  ])('maps %o to %i', async (error, status) => {
    save.execute.mockResolvedValue(err(error));

    const response = await request(
      'POST',
      `/notes/${NOTE_ID}/artifacts/html`,
      DRAFT
    );

    expect(response.status).toBe(status);
    expect((await response.json()).code).toBe(error.code);
  });

  it('reads versions with numeric parameters and default paging', async () => {
    versions.execute.mockResolvedValue(ok({}));
    versions.list.mockResolvedValue(ok({}));

    await request('GET', `/artifacts/${ARTIFACT_ID}/versions/3`);
    await request('GET', `/artifacts/${ARTIFACT_ID}/versions`);

    expect(versions.execute).toHaveBeenCalledWith({
      artifactId: ARTIFACT_ID,
      userId: USER_ID,
      version: 3,
    });
    expect(versions.list).toHaveBeenCalledWith({
      artifactId: ARTIFACT_ID,
      userId: USER_ID,
      page: 1,
      limit: 25,
    });
  });

  it('switches the version, and answers 404 for one that is gone', async () => {
    setCurrent.execute.mockResolvedValue(
      err(ArtifactErrors.versionNotFound(9))
    );

    const response = await request('PATCH', `/artifacts/${ARTIFACT_ID}`, {
      currentVersion: 9,
    });

    expect(response.status).toBe(404);
    expect(setCurrent.execute).toHaveBeenCalledWith({
      artifactId: ARTIFACT_ID,
      userId: USER_ID,
      version: 9,
    });
  });

  it('answers 403 while AI is switched off', async () => {
    flags.isEnabled.mockResolvedValue(false);

    const response = await request('GET', `/artifacts/${ARTIFACT_ID}/versions`);

    expect(response.status).toBe(403);
    expect(versions.list).not.toHaveBeenCalled();
  });

  it('stops saving, but not reading or switching, while HTML artifacts are switched off', async () => {
    flags.isEnabled.mockImplementation(
      async (flag: string) => flag !== FEATURE_FLAG_KEYS.HTML_ARTIFACTS
    );
    versions.execute.mockResolvedValue(ok({}));
    versions.list.mockResolvedValue(ok({}));
    setCurrent.execute.mockResolvedValue(ok({}));

    const statuses = async (calls: [string, string, unknown?][]) =>
      Promise.all(calls.map(async (call) => (await request(...call)).status));

    expect(
      await statuses([
        ['POST', `/notes/${NOTE_ID}/artifacts/html`, DRAFT],
        ['POST', `/artifacts/${ARTIFACT_ID}/versions`, DRAFT],
      ])
    ).toEqual([403, 403]);
    expect(save.execute).not.toHaveBeenCalled();
    expect(
      await statuses([
        ['GET', `/artifacts/${ARTIFACT_ID}/versions`],
        ['GET', `/artifacts/${ARTIFACT_ID}/versions/1`],
        ['PATCH', `/artifacts/${ARTIFACT_ID}`, { currentVersion: 1 }],
      ])
    ).toEqual([200, 200, 200]);
  });

  it('stops saving while AI is switched off, whatever the HTML artifacts flag says', async () => {
    flags.isEnabled.mockImplementation(
      async (flag: string) => flag !== FEATURE_FLAG_KEYS.AI_ENABLED
    );

    const response = await request(
      'POST',
      `/notes/${NOTE_ID}/artifacts/html`,
      DRAFT
    );

    expect(response.status).toBe(403);
    expect(save.execute).not.toHaveBeenCalled();
  });
});

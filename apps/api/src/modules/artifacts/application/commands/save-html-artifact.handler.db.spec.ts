import { createHash, randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  ARTIFACT_TYPE,
  HTML_ARTIFACT_MAX_VERSIONS,
} from '@knowtis/shared-types';

import {
  artifacts,
  artifactVersions,
} from '../../../../database/schema/artifacts.schema';
import { conversations } from '../../../../database/schema/conversations.schema';
import { notes } from '../../../../database/schema/notes.schema';
import { DB_AVAILABLE } from '../../../../test-support/database';
import {
  createSharingFixture,
  type SharingFixture,
} from '../../../notes/__tests__/sharing.fixture';
import { GetNoteHandler } from '../../../notes/application/queries/get-note.handler';
import { DrizzleNoteReadRepository } from '../../../notes/infrastructure/persistence/drizzle-note-read.repository';
import { DrizzleNoteRepository } from '../../../notes/infrastructure/persistence/drizzle-note.repository';
import { DrizzleTagRepository } from '../../../notes/infrastructure/persistence/drizzle-tag.repository';
import { ArtifactErrorCodes } from '../../domain/errors/artifact.errors';
import type { DraftReader, HtmlDraft } from '../../domain/ports/draft-reader';
import { DrizzleArtifactRepository } from '../../infrastructure/persistence/drizzle-artifact.repository';
import { DrizzleHtmlArtifactRepository } from '../../infrastructure/persistence/drizzle-html-artifact.repository';
import { GetHtmlArtifactVersionHandler } from '../queries/get-html-artifact-version.handler';
import { GetSharedNoteArtifactsHandler } from '../queries/get-shared-note-artifacts.handler';
import { SaveHtmlArtifactHandler } from './save-html-artifact.handler';
import { SetCurrentHtmlVersionHandler } from './set-current-html-version.handler';

const MODEL = 'test/model';
const TURN_ID = randomUUID();
const FIRST_PAGE = { page: 1, limit: 100 };

const pageOf = (text: string) => `<!doctype html><p>${text}</p>`;

describe.runIf(DB_AVAILABLE)('saving html artifacts', () => {
  let f: SharingFixture;
  let conversationId: string;
  let drafts: Map<string, HtmlDraft>;
  let draftReaders: string[];
  let save: SaveHtmlArtifactHandler;
  let setCurrent: SetCurrentHtmlVersionHandler;
  let versions: GetHtmlArtifactVersionHandler;
  let shared: GetSharedNoteArtifactsHandler;

  const draft = (draftId: string, overrides: Partial<HtmlDraft> = {}) => {
    drafts.set(draftId, {
      noteId: f.ids.note,
      title: 'Chart',
      html: pageOf(draftId),
      tainted: false,
      model: MODEL,
      turnId: TURN_ID,
      ...overrides,
    });
    return draftId;
  };

  const create = (draftId: string, userId = f.ids.owner) =>
    save.execute({ userId, noteId: f.ids.note, conversationId, draftId });

  const addVersion = (
    artifactId: string,
    draftId: string,
    userId = f.ids.owner
  ) => save.execute({ userId, artifactId, conversationId, draftId });

  const createArtifact = async (draftId = 'first', userId = f.ids.owner) =>
    (await create(draft(draftId), userId))._unsafeUnwrap().artifactId;

  const currentVersionOf = async (artifactId: string) => {
    const [row] = await f.db
      .select({ content: artifacts.content })
      .from(artifacts)
      .where(eq(artifacts.id, artifactId));
    return row?.content;
  };

  const storedVersions = async (artifactId: string) =>
    (
      await versions.list({ artifactId, userId: f.ids.owner, ...FIRST_PAGE })
    )._unsafeUnwrap();

  beforeAll(async () => {
    f = await createSharingFixture();
    conversationId = randomUUID();
    await f.db
      .insert(conversations)
      .values({ id: conversationId, userId: f.ids.owner });

    const reader: DraftReader = {
      findDraft: (userId, conversation, draftId) =>
        Promise.resolve(
          conversation === conversationId && draftReaders.includes(userId)
            ? (drafts.get(draftId) ?? null)
            : null
        ),
    };
    const getNote = new GetNoteHandler(
      new DrizzleNoteRepository(f.db),
      new DrizzleTagRepository(f.db)
    );
    const artifactRepo = new DrizzleArtifactRepository(f.db);
    const htmlRepo = new DrizzleHtmlArtifactRepository(f.db);
    save = new SaveHtmlArtifactHandler(reader, artifactRepo, htmlRepo, getNote);
    setCurrent = new SetCurrentHtmlVersionHandler(artifactRepo, htmlRepo);
    versions = new GetHtmlArtifactVersionHandler(artifactRepo, htmlRepo);
    shared = new GetSharedNoteArtifactsHandler(
      new DrizzleNoteReadRepository(f.db),
      artifactRepo,
      htmlRepo
    );
  });

  beforeEach(async () => {
    drafts = new Map();
    draftReaders = [f.ids.owner, f.ids.editor, f.ids.viewer, f.ids.stranger];
    await f.db.delete(artifacts).where(eq(artifacts.sourceNoteId, f.ids.note));
  });

  afterAll(async () => {
    await f?.close();
  });

  it('stores version 1 with the provenance of the draft', async () => {
    const html = pageOf('año 🚀');
    const saved = await create(draft('call-1', { html, tainted: true }));

    const { artifactId, version } = saved._unsafeUnwrap();
    expect(version).toBe(1);
    const [artifact] = await f.db
      .select()
      .from(artifacts)
      .where(eq(artifacts.id, artifactId));
    expect(artifact).toMatchObject({
      type: ARTIFACT_TYPE.HTML,
      userId: f.ids.owner,
      sourceNoteId: f.ids.note,
      title: 'Chart',
      content: { currentVersion: 1 },
    });
    const [row] = await f.db
      .select()
      .from(artifactVersions)
      .where(eq(artifactVersions.artifactId, artifactId));
    expect(row).toMatchObject({
      version: 1,
      html,
      sizeBytes: Buffer.byteLength(html),
      sha256: createHash('sha256').update(html).digest('hex'),
      tainted: true,
      model: MODEL,
      conversationId,
      turnId: TURN_ID,
    });
  });

  it('adds the next version and makes it current', async () => {
    const artifactId = await createArtifact();

    const saved = await addVersion(artifactId, draft('second'));

    expect(saved._unsafeUnwrap()).toEqual({ artifactId, version: 2 });
    expect(await currentVersionOf(artifactId)).toEqual({ currentVersion: 2 });
    const { items, total } = await storedVersions(artifactId);
    expect(total).toBe(2);
    expect(items.map(({ version }) => version)).toEqual([2, 1]);
    expect(items[0]).not.toHaveProperty('html');
  });

  it('reuses the stored version when the HTML is identical', async () => {
    const artifactId = await createArtifact();
    await addVersion(artifactId, draft('second'));

    const again = await addVersion(artifactId, 'first');

    expect(again._unsafeUnwrap().version).toBe(1);
    expect(await currentVersionOf(artifactId)).toEqual({ currentVersion: 1 });
    expect((await storedVersions(artifactId)).total).toBe(2);
  });

  it('never lets a tainted draft reuse an untainted version', async () => {
    const artifactId = await createArtifact();
    const html = pageOf('first');

    const tainted = await addVersion(
      artifactId,
      draft('same-html', { html, tainted: true })
    );
    expect(tainted._unsafeUnwrap().version).toBe(2);

    const clean = await addVersion(artifactId, 'first');
    expect(clean._unsafeUnwrap().version).toBe(2);
  });

  it(`keeps the latest ${HTML_ARTIFACT_MAX_VERSIONS} versions`, async () => {
    const artifactId = await createArtifact('v1');
    for (let version = 2; version <= HTML_ARTIFACT_MAX_VERSIONS; version += 1) {
      await addVersion(artifactId, draft(`v${version}`));
    }
    expect((await storedVersions(artifactId)).total).toBe(20);

    await addVersion(artifactId, draft('v21'));

    const { items, total } = await storedVersions(artifactId);
    expect(total).toBe(20);
    expect(items[0]?.version).toBe(21);
    expect(items.at(-1)?.version).toBe(2);
  });

  it('numbers concurrent saves without a gap or a collision', async () => {
    const artifactId = await createArtifact();

    const saved = await Promise.all(
      ['a', 'b', 'c'].map((id) => addVersion(artifactId, draft(id)))
    );

    expect(
      saved.map((result) => result._unsafeUnwrap().version).toSorted()
    ).toEqual([2, 3, 4]);
  });

  it('switches the current version, and only to one that exists', async () => {
    const artifactId = await createArtifact();
    await addVersion(artifactId, draft('second'));
    const input = { artifactId, userId: f.ids.owner };

    expect((await setCurrent.execute({ ...input, version: 1 })).isOk()).toBe(
      true
    );
    expect(await currentVersionOf(artifactId)).toEqual({ currentVersion: 1 });

    expect(
      (await setCurrent.execute({ ...input, version: 3 }))._unsafeUnwrapErr()
        .code
    ).toBe(ArtifactErrorCodes.ARTIFACT_VERSION_NOT_FOUND);
    expect(await currentVersionOf(artifactId)).toEqual({ currentVersion: 1 });
  });

  it('returns one version with its HTML', async () => {
    const artifactId = await createArtifact();
    const input = { artifactId, userId: f.ids.owner };

    expect(
      (await versions.execute({ ...input, version: 1 }))._unsafeUnwrap()
    ).toMatchObject({ version: 1, html: pageOf('first'), tainted: false });
    expect(
      (await versions.execute({ ...input, version: 2 }))._unsafeUnwrapErr().code
    ).toBe(ArtifactErrorCodes.ARTIFACT_VERSION_NOT_FOUND);
  });

  it("hides another user's artifact from every operation", async () => {
    const artifactId = await createArtifact();
    const input = { artifactId, userId: f.ids.editor };

    const results = [
      await addVersion(artifactId, draft('second'), f.ids.editor),
      await setCurrent.execute({ ...input, version: 1 }),
      await versions.execute({ ...input, version: 1 }),
      await versions.list({ ...input, ...FIRST_PAGE }),
    ];

    expect(results.map((result) => result._unsafeUnwrapErr().code)).toEqual(
      results.map(() => ArtifactErrorCodes.ARTIFACT_NOT_FOUND)
    );
    expect((await storedVersions(artifactId)).total).toBe(1);
  });

  it('refuses an artifact of another type', async () => {
    const [quiz] = await f.db
      .insert(artifacts)
      .values({
        type: ARTIFACT_TYPE.QUIZ,
        userId: f.ids.owner,
        sourceNoteId: f.ids.note,
        title: 'Quiz',
        content: { questions: [] },
      })
      .returning();

    const saved = await addVersion(quiz?.id ?? '', draft('second'));

    expect(saved._unsafeUnwrapErr().code).toBe(
      ArtifactErrorCodes.INVALID_ARTIFACT_TYPE
    );
  });

  it('refuses a missing draft and a draft written for another note', async () => {
    const artifactId = await createArtifact();
    draft('foreign', { noteId: randomUUID() });

    for (const result of [
      await create('nope'),
      await create('foreign'),
      await addVersion(artifactId, 'foreign'),
    ]) {
      expect(result._unsafeUnwrapErr().code).toBe(
        ArtifactErrorCodes.ARTIFACT_DRAFT_NOT_FOUND
      );
    }
  });

  it('saves a draft for its note however the caller spells the note id', async () => {
    const saved = await save.execute({
      userId: f.ids.owner,
      noteId: f.ids.note.toUpperCase(),
      conversationId,
      draftId: draft('first'),
    });

    const { artifactId, version } = saved._unsafeUnwrap();
    expect(version).toBe(1);
    const [artifact] = await f.db
      .select({ sourceNoteId: artifacts.sourceNoteId })
      .from(artifacts)
      .where(eq(artifacts.id, artifactId));
    expect(artifact?.sourceNoteId).toBe(f.ids.note);
  });

  it('looks the draft up as the user who saves', async () => {
    draftReaders = [f.ids.owner];
    draft('mine');

    expect((await create('mine')).isOk()).toBe(true);
    expect((await create('mine', f.ids.editor))._unsafeUnwrapErr().code).toBe(
      ArtifactErrorCodes.ARTIFACT_DRAFT_NOT_FOUND
    );
  });

  it('refuses HTML the lint rejects and stores nothing', async () => {
    const saved = await create(
      draft('bad', { html: '<img src="https://evil.test/a.png">' })
    );

    expect(saved._unsafeUnwrapErr().code).toBe(
      ArtifactErrorCodes.HTML_ARTIFACT_REJECTED
    );
    expect(
      await f.db
        .select()
        .from(artifacts)
        .where(eq(artifacts.sourceNoteId, f.ids.note))
    ).toEqual([]);
  });

  it('re-checks that the user can still read the note', async () => {
    const viewerArtifact = await createArtifact('first', f.ids.viewer);
    const strangerArtifact = await createArtifact('first', f.ids.stranger);
    await f.db
      .update(notes)
      .set({ generalAccess: 'restricted' })
      .where(eq(notes.id, f.ids.note));
    try {
      draft('second');
      for (const refused of [
        await create('second', f.ids.stranger),
        await addVersion(strangerArtifact, 'second', f.ids.stranger),
      ]) {
        expect(refused._unsafeUnwrapErr().code).toBe(
          ArtifactErrorCodes.ARTIFACT_NOTE_NOT_FOUND
        );
      }
      const viewer = await addVersion(viewerArtifact, 'second', f.ids.viewer);
      expect(viewer._unsafeUnwrap().version).toBe(2);
    } finally {
      await f.db
        .update(notes)
        .set({ generalAccess: 'anyone_with_link' })
        .where(eq(notes.id, f.ids.note));
    }
  });

  it("puts only the note owner's HTML on the public link, at its current version", async () => {
    const artifactId = await createArtifact();
    await addVersion(artifactId, draft('second', { tainted: true }));
    await addVersion(artifactId, draft('third'));
    await setCurrent.execute({
      artifactId,
      userId: f.ids.owner,
      version: 2,
    });
    await createArtifact('by-editor', f.ids.editor);

    const listed = (await shared.execute(`s1-${f.ids.note}`))._unsafeUnwrap();

    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: artifactId,
      current: { version: 2, html: pageOf('second'), tainted: true },
    });
  });

  it('points at the version it returns when the current one changes mid-read', async () => {
    const artifactId = await createArtifact();
    await addVersion(artifactId, draft('second'));
    const artifactRepo = new DrizzleArtifactRepository(f.db);
    const findBySourceNoteId =
      artifactRepo.findBySourceNoteId.bind(artifactRepo);
    artifactRepo.findBySourceNoteId = async (noteId) => {
      const found = await findBySourceNoteId(noteId);
      await setCurrent.execute({
        artifactId,
        userId: f.ids.owner,
        version: 1,
      });
      return found;
    };
    const racing = new GetSharedNoteArtifactsHandler(
      new DrizzleNoteReadRepository(f.db),
      artifactRepo,
      new DrizzleHtmlArtifactRepository(f.db)
    );

    const listed = (await racing.execute(`s1-${f.ids.note}`))._unsafeUnwrap();

    expect(listed[0]).toMatchObject({
      content: { currentVersion: 1 },
      current: { version: 1 },
    });
  });
});

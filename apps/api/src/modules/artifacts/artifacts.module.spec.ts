import 'reflect-metadata';

import { Test, type TestingModule } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  bootConfigModule,
  infrastructureStub,
} from '../../test-support/module-boot';
import { MessagePartsDraftReader } from '../agent/infrastructure/persistence/message-parts-draft.reader';
import { AI_REDIS } from '../ai/infrastructure/redis/ai-redis.provider';
import { SaveHtmlArtifactHandler } from './application/commands/save-html-artifact.handler';
import { ArtifactsModule } from './artifacts.module';
import { HtmlArtifactsController } from './html-artifacts.controller';

const COMPILE_TIMEOUT_MS = 15_000;

describe('ArtifactsModule wiring', () => {
  let moduleRef: TestingModule;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [bootConfigModule(), ArtifactsModule],
    })
      .overrideProvider(AI_REDIS)
      .useValue(infrastructureStub())
      .useMocker(infrastructureStub)
      .compile();
  }, COMPILE_TIMEOUT_MS);

  afterAll(async () => {
    await moduleRef?.close();
  });

  it('saves the drafts the agent keeps in its conversations', () => {
    const handler = moduleRef.get(SaveHtmlArtifactHandler);
    const drafts = moduleRef.get(MessagePartsDraftReader, { strict: false });

    expect(drafts).toBeInstanceOf(MessagePartsDraftReader);
    expect(Object.values(handler)).toContain(drafts);
    expect(Object.values(moduleRef.get(HtmlArtifactsController))).toContain(
      handler
    );
  });
});

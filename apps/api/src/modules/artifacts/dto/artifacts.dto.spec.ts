import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';

import {
  GenerateArtifactDto,
  HtmlArtifactVersionParamsDto,
  SaveHtmlArtifactDto,
  StudyQueryDto,
} from './artifacts.dto';

const TZ_MESSAGE = 'tz must be an IANA time zone name';

async function validateTz(tz: unknown) {
  return validate(plainToInstance(StudyQueryDto, { tz }));
}

describe('GenerateArtifactDto', () => {
  const validateType = (type: string) =>
    validate(
      plainToInstance(GenerateArtifactDto, {
        noteId: '11111111-1111-4111-8111-111111111501',
        type,
      })
    );

  it.each(['flashcard_deck', 'quiz', 'summary', 'mind_map'])(
    'accepts %s',
    async (type) => {
      expect(await validateType(type)).toHaveLength(0);
    }
  );

  it('rejects html, which only a saved draft creates', async () => {
    const errors = await validateType('html');
    expect(errors.map((error) => error.property)).toEqual(['type']);
  });
});

describe('html artifact DTOs', () => {
  const ID = '11111111-1111-4111-8111-111111111501';

  it.each([
    ['1', 0],
    ['2147483647', 0],
    ['0', 1],
    ['2147483648', 1],
    ['1.5', 1],
    ['abc', 1],
  ])('validates version %s with %i errors', async (version, errors) => {
    const params = plainToInstance(HtmlArtifactVersionParamsDto, {
      id: ID,
      version,
    });
    expect(await validate(params)).toHaveLength(errors);
  });

  it.each([
    [ID, 0],
    ['tool_0', 1],
    ['', 1],
    [undefined, 1],
  ])('answers draft id %j with %i errors', async (draftId, errors) => {
    const dto = plainToInstance(SaveHtmlArtifactDto, {
      conversationId: ID,
      draftId,
    });
    expect(await validate(dto)).toHaveLength(errors);
  });
});

describe('StudyQueryDto', () => {
  it.each([
    'Asia/Kolkata',
    'Europe/Kyiv',
    'UTC',
    'America/Mexico_City',
    'America/Argentina/Buenos_Aires',
    'Etc/UTC',
  ])('accepts the zone name %s browsers report', async (tz) => {
    expect(await validateTz(tz)).toHaveLength(0);
  });

  it('accepts an omitted tz', async () => {
    expect(await validate(plainToInstance(StudyQueryDto, {}))).toHaveLength(0);
  });

  it.each(['Not/AZone', '', '  ', '+05:30', '-08:00'])(
    'rejects %j with the time zone message',
    async (tz) => {
      const errors = await validateTz(tz);
      expect(errors).toHaveLength(1);
      expect(Object.values(errors[0]?.constraints ?? {})).toEqual([TZ_MESSAGE]);
    }
  );
});

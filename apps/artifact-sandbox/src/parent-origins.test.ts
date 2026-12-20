import { describe, expect, it } from 'vitest';

import { parseParentOrigins } from './parent-origins';

describe('parseParentOrigins', () => {
  it.each([undefined, '', '   '])(
    'falls back to the local notes app when the variable is %j',
    (raw) => {
      expect(parseParentOrigins(raw)).toEqual(['http://localhost:4200']);
    }
  );

  it('splits a comma-separated list and trims each origin', () => {
    expect(
      parseParentOrigins(' https://knowtis.app , http://127.0.0.1:4273 ,')
    ).toEqual(['https://knowtis.app', 'http://127.0.0.1:4273']);
  });

  it.each([
    ',',
    '*',
    'null',
    'knowtis.app',
    'https://knowtis.app/',
    'https://knowtis.app/notes',
    'https://*.knowtis.app',
    'ftp://knowtis.app',
    'https://knowtis.app,https://evil.example/path',
  ])('refuses %j, which is not a list of exact http(s) origins', (raw) => {
    expect(() => parseParentOrigins(raw)).toThrow(
      /VITE_ARTIFACT_PARENT_ORIGINS/
    );
  });
});

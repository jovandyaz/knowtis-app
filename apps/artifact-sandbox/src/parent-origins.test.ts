import { describe, expect, it } from 'vitest';

import { parseParentOrigins } from './parent-origins';

describe('parseParentOrigins', () => {
  it.each([undefined, '', '   '])(
    'falls back to the local notes app when the variable is %j',
    (raw) => {
      expect(parseParentOrigins(raw)).toEqual(['http://localhost:4200']);
    }
  );

  it.each([undefined, '', '   '])(
    'fails a Vercel build when the variable is %j, since the deployed shim would accept only the notes dev server',
    (raw) => {
      expect(() => parseParentOrigins(raw, { vercelBuild: true })).toThrow(
        /VITE_ARTIFACT_PARENT_ORIGINS must be set for a Vercel build/
      );
    }
  );

  it('accepts the configured list in a Vercel build', () => {
    expect(
      parseParentOrigins('https://knowtis.app', { vercelBuild: true })
    ).toEqual(['https://knowtis.app']);
  });

  it('splits a comma-separated list and trims each origin', () => {
    expect(
      parseParentOrigins(' https://knowtis.app , http://127.0.0.1:4273 ,')
    ).toEqual(['https://knowtis.app', 'http://127.0.0.1:4273']);
  });

  it('keeps the first occurrence of an origin listed more than once', () => {
    expect(
      parseParentOrigins(
        'capacitor://localhost, https://knowtis.app ,capacitor://localhost,https://knowtis.app'
      )
    ).toEqual(['capacitor://localhost', 'https://knowtis.app']);
  });

  it('accepts the Capacitor iOS app origin, capacitor://localhost, as it is', () => {
    expect(parseParentOrigins('capacitor://localhost')).toEqual([
      'capacitor://localhost',
    ]);
  });

  it('accepts the production list, the web app and the Capacitor iOS app, in a Vercel build', () => {
    expect(
      parseParentOrigins('https://knowtis.app,capacitor://localhost', {
        vercelBuild: true,
      })
    ).toEqual(['https://knowtis.app', 'capacitor://localhost']);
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
    'capacitor://evil',
    'capacitor:',
    'capacitor://',
    'capacitor://localhost/',
    'capacitor://localhost:1',
    'capacitor://localhost?',
    'capacitor://localhost#',
    'capacitor://user@localhost',
    'capacitor://localhost.evil.example',
    'CAPACITOR://localhost',
    'capacitor://LOCALHOST',
    'Capacitor://Localhost',
    'ionic://localhost',
    'file://',
    'file:///',
    'https://knowtis.app,capacitor://evil',
  ])(
    'refuses %j, which is not a list of exact http(s) origins and capacitor://localhost',
    (raw) => {
      expect(() => parseParentOrigins(raw)).toThrow(
        /VITE_ARTIFACT_PARENT_ORIGINS/
      );
    }
  );
});

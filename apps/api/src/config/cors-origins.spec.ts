import { describe, expect, it } from 'vitest';

import { buildAllowedOrigins, buildCorsOptions } from './cors-origins';

const IOS_APP_ORIGIN = 'capacitor://localhost';

describe('buildAllowedOrigins', () => {
  it('returns exactly the frontend URL and the iOS app in production', () => {
    expect(buildAllowedOrigins('production', 'https://knowtis.app')).toEqual([
      'https://knowtis.app',
      IOS_APP_ORIGIN,
    ]);
  });

  it('excludes localhost origins in production', () => {
    const origins = buildAllowedOrigins('production', 'https://knowtis.app');

    expect(origins).not.toContain('http://localhost:4200');
    expect(origins).not.toContain('http://localhost:4400');
  });

  it('includes localhost dev origins outside production', () => {
    expect(
      buildAllowedOrigins('development', 'https://staging.knowtis.app')
    ).toEqual([
      'https://staging.knowtis.app',
      'http://localhost:4200',
      'http://localhost:4400',
      IOS_APP_ORIGIN,
    ]);
  });

  it('does not duplicate the frontend URL when it is a localhost origin', () => {
    expect(buildAllowedOrigins('development', 'http://localhost:4200')).toEqual(
      ['http://localhost:4200', 'http://localhost:4400', IOS_APP_ORIGIN]
    );
  });

  it.each(['production', 'development', 'test'])(
    'allows the iOS app origin in %s',
    (nodeEnv) => {
      expect(buildAllowedOrigins(nodeEnv, 'https://knowtis.app')).toContain(
        IOS_APP_ORIGIN
      );
    }
  );
});

describe('backoffice origin', () => {
  it('includes the backoffice URL in production when set', () => {
    expect(
      buildAllowedOrigins(
        'production',
        'https://knowtis.app',
        'https://admin.knowtis.app'
      )
    ).toEqual([
      'https://knowtis.app',
      'https://admin.knowtis.app',
      IOS_APP_ORIGIN,
    ]);
  });

  it('excludes the backoffice entry when unset', () => {
    expect(buildAllowedOrigins('production', 'https://knowtis.app')).toEqual([
      'https://knowtis.app',
      IOS_APP_ORIGIN,
    ]);
  });

  it('includes backoffice URL alongside local dev origins outside production', () => {
    const origins = buildAllowedOrigins(
      'development',
      'http://localhost:4200',
      'http://localhost:4400'
    );
    expect(origins).toContain('http://localhost:4400');
    expect(origins).toContain('http://localhost:4200');
  });

  it('does not duplicate the backoffice URL when it matches a local dev origin', () => {
    const origins = buildAllowedOrigins(
      'development',
      'http://localhost:4200',
      'http://localhost:4400'
    );
    expect(origins.filter((o) => o === 'http://localhost:4400')).toHaveLength(
      1
    );
  });
});

describe('buildCorsOptions', () => {
  const ORIGINS = ['https://knowtis.app'];

  // Spelled out rather than read from RETRY_AFTER_HEADER: comparing the
  // implementation against its own constant cannot catch a wrong header name.
  it('exposes Retry-After, which is not CORS-safelisted', () => {
    expect(buildCorsOptions(ORIGINS).exposedHeaders).toEqual(['Retry-After']);
  });

  it('keeps the origin allowlist and credentialed requests', () => {
    expect(buildCorsOptions(ORIGINS)).toEqual({
      origin: ORIGINS,
      credentials: true,
      exposedHeaders: ['Retry-After'],
    });
  });

  it('keeps an empty allowlist empty instead of widening it', () => {
    expect(buildCorsOptions([])).toEqual({
      origin: [],
      credentials: true,
      exposedHeaders: ['Retry-After'],
    });
  });

  it('keeps every allowed origin, in order', () => {
    const origins = ['https://knowtis.app', 'https://backoffice.knowtis.app'];

    expect(buildCorsOptions(origins)).toEqual({
      origin: origins,
      credentials: true,
      exposedHeaders: ['Retry-After'],
    });
  });
});

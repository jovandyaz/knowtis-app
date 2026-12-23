import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { deriveWsBaseUrl, resolveWsBaseUrl } from './ws-url';

describe('deriveWsBaseUrl', () => {
  it('strips a trailing /api segment', () => {
    expect(deriveWsBaseUrl('https://api.example.com/api')).toBe(
      'https://api.example.com'
    );
  });

  it('strips a trailing versioned /api/vN segment', () => {
    expect(deriveWsBaseUrl('https://api.example.com/api/v1')).toBe(
      'https://api.example.com'
    );
  });

  it('strips trailing slashes after the api segment', () => {
    expect(deriveWsBaseUrl('https://api.example.com/api/v1/')).toBe(
      'https://api.example.com'
    );
  });

  it('leaves a URL without an /api suffix unchanged', () => {
    expect(deriveWsBaseUrl('https://my-api.example.com')).toBe(
      'https://my-api.example.com'
    );
  });

  it('does not corrupt URLs containing /api mid-path', () => {
    expect(deriveWsBaseUrl('https://example.com/api/notes')).toBe(
      'https://example.com/api/notes'
    );
    expect(deriveWsBaseUrl('https://example.com/apiary/api/v2')).toBe(
      'https://example.com/apiary'
    );
  });

  it('does not corrupt hostnames that contain "api"', () => {
    expect(deriveWsBaseUrl('https://api.example.com')).toBe(
      'https://api.example.com'
    );
  });
});

describe('resolveWsBaseUrl', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_WS_URL', undefined);
    vi.stubEnv('VITE_API_URL', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('prefers VITE_WS_URL, without its trailing slashes', () => {
    vi.stubEnv('VITE_WS_URL', 'https://ws.example.com//');
    vi.stubEnv('VITE_API_URL', 'https://api.example.com/api/v1');

    expect(resolveWsBaseUrl()).toBe('https://ws.example.com');
  });

  it('derives the origin from VITE_API_URL when VITE_WS_URL is unset', () => {
    vi.stubEnv('VITE_API_URL', 'https://api.example.com/api/v1');

    expect(resolveWsBaseUrl()).toBe('https://api.example.com');
  });

  it('falls back to the local API in development', () => {
    vi.stubEnv('DEV', true);

    expect(resolveWsBaseUrl()).toBe('http://localhost:3333');
  });

  it('refuses to guess an origin outside development', () => {
    vi.stubEnv('DEV', false);

    expect(() => resolveWsBaseUrl()).toThrow(
      'VITE_WS_URL or VITE_API_URL must be set outside development'
    );
  });
});

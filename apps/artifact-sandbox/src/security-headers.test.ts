import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

interface VercelHeaderRule {
  source: string;
  headers: { key: string; value: string }[];
}

const VERCEL_CONFIG_PATH = resolve(import.meta.dirname, '../vercel.json');
const FRAME_HTML_PATH = resolve(import.meta.dirname, '../v1/frame.html');
const ALL_ROUTES_SOURCE = '/(.*)';
const FRAME_SOURCE = '/v1/frame.html';
const CSP_HEADER = 'Content-Security-Policy';

const EXPECTED_CSP_DIRECTIVES: [string, string[]][] = [
  ['default-src', ["'none'"]],
  ['script-src', ["'self'"]],
  ['style-src', ["'self'"]],
  ['frame-src', ["'self'", 'about:']],
  ['frame-ancestors', ['https://knowtis.app']],
  ['base-uri', ["'none'"]],
  ['form-action', ["'none'"]],
];

function headerRules(): VercelHeaderRule[] | undefined {
  const config = JSON.parse(readFileSync(VERCEL_CONFIG_PATH, 'utf8')) as {
    headers?: VercelHeaderRule[];
  };
  return config.headers;
}

function cspDirectives(): [string, string[]][] {
  const csp = headerRules()
    ?.find(({ source }) => source === ALL_ROUTES_SOURCE)
    ?.headers.find(({ key }) => key === CSP_HEADER)?.value;
  return (csp ?? '')
    .split(';')
    .map((directive) => directive.trim().split(/\s+/))
    .filter(([name]) => name !== '')
    .map(([name, ...sources]) => [name, sources]);
}

describe('artifact sandbox security headers (apps/artifact-sandbox/vercel.json)', () => {
  it('sends exactly these headers: a CSP on every route, and no-store on the frame so a header change reaches returning browsers', () => {
    expect(headerRules()).toEqual([
      {
        source: ALL_ROUTES_SOURCE,
        headers: [
          { key: CSP_HEADER, value: expect.any(String) },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
        ],
      },
      {
        source: FRAME_SOURCE,
        headers: [{ key: 'Cache-Control', value: 'no-store' }],
      },
    ]);
  });

  it('declares every CSP directive once, with exactly these sources', () => {
    expect(cspDirectives()).toEqual(EXPECTED_CSP_DIRECTIVES);
  });

  it('serves a frame.html whose only script and stylesheet are files, which script-src and style-src self allow', () => {
    const html = readFileSync(FRAME_HTML_PATH, 'utf8');

    expect(html).not.toMatch(/<base[\s>]/i);
    expect(html).not.toMatch(/<style[\s>]/i);
    expect(html).not.toMatch(/\sstyle=/i);
    expect(html.match(/<script\b[^>]*>/gi)).toEqual([
      expect.stringMatching(/\ssrc="[^"]+"/),
    ]);
  });
});

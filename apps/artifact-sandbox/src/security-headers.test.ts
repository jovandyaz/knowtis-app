import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { injectCsp } from './inject-csp';

interface VercelHeader {
  key: string;
  value: string;
}

interface VercelHeaderRule {
  source: string;
  headers: VercelHeader[];
}

type CspDirectives = [string, string[]][];

const APP_ROOT = resolve(import.meta.dirname, '..');
const VERCEL_CONFIG_PATH = resolve(APP_ROOT, 'vercel.json');
const FRAME_HTML_PATH = resolve(APP_ROOT, 'v1/frame.html');
const CHILD_HTML_PATH = resolve(APP_ROOT, 'public/v1/child.html');

const ALL_ROUTES_SOURCE = '/(.*)';
const ALL_BUT_CHILD_SOURCE = '/((?!v1/child\\.html).*)';
const FRAME_PATH = '/v1/frame.html';
const CHILD_PATH = '/v1/child.html';
const CSP_HEADER = 'Content-Security-Policy';
const APP_ORIGIN = 'https://knowtis.app';

const SHIM_CSP_DIRECTIVES: CspDirectives = [
  ['default-src', ["'none'"]],
  ['script-src', ["'self'"]],
  ['style-src', ["'self'"]],
  ['frame-src', ["'self'"]],
  ['frame-ancestors', [APP_ORIGIN]],
  ['base-uri', ["'none'"]],
  ['form-action', ["'none'"]],
];

const CHILD_CSP_DIRECTIVES: CspDirectives = [
  ['default-src', ["'none'"]],
  ['script-src', ["'unsafe-inline'"]],
  ['style-src', ["'unsafe-inline'"]],
  ['img-src', ['data:', 'blob:']],
  ['font-src', ['data:']],
  ['media-src', ['data:', 'blob:']],
  ['connect-src', ["'none'"]],
  ['form-action', ["'none'"]],
  ['base-uri', ["'none'"]],
  ['frame-ancestors', ["'self'", APP_ORIGIN]],
];

function headerRules(): VercelHeaderRule[] | undefined {
  const config = JSON.parse(readFileSync(VERCEL_CONFIG_PATH, 'utf8')) as {
    headers?: VercelHeaderRule[];
  };
  return config.headers;
}

// Vercel matches sources with path-to-regexp, not RegExp; the two only differ
// on unescaped dots, which never change the result for these literal paths.
function headersFor(path: string, key: string): string[] {
  return (headerRules() ?? [])
    .filter(({ source }) => new RegExp(`^${source}$`).test(path))
    .flatMap(({ headers }) => headers)
    .filter((header) => header.key === key)
    .map(({ value }) => value);
}

function parseCsp(csp: string | undefined): CspDirectives {
  return (csp ?? '')
    .split(';')
    .map((directive) => directive.trim().split(/\s+/))
    .filter(([name]) => name !== '')
    .map(([name, ...sources]) => [name, sources]);
}

function injectedArtifactCsp(): string | undefined {
  return (
    new DOMParser()
      .parseFromString(injectCsp(''), 'text/html')
      .head.firstElementChild?.getAttribute('content') ?? undefined
  );
}

describe('artifact sandbox security headers (apps/artifact-sandbox/vercel.json)', () => {
  it('sends exactly these rules: no-referrer and nosniff everywhere, the shim CSP everywhere but child.html, the child CSP on child.html, and no-store on both pages', () => {
    expect(headerRules()).toEqual([
      {
        source: ALL_ROUTES_SOURCE,
        headers: [
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
        ],
      },
      {
        source: ALL_BUT_CHILD_SOURCE,
        headers: [{ key: CSP_HEADER, value: expect.any(String) }],
      },
      {
        source: FRAME_PATH,
        headers: [{ key: 'Cache-Control', value: 'no-store' }],
      },
      {
        source: CHILD_PATH,
        headers: [
          { key: CSP_HEADER, value: expect.any(String) },
          { key: 'Cache-Control', value: 'no-store' },
        ],
      },
    ]);
  });

  it.each([FRAME_PATH, '/assets/frame-1a2b3c.js', '/missing'])(
    'gives %s exactly one CSP, the shim policy',
    (path) => {
      const csps = headersFor(path, CSP_HEADER);

      expect(csps).toHaveLength(1);
      expect(parseCsp(csps[0])).toEqual(SHIM_CSP_DIRECTIVES);
    }
  );

  it('gives child.html exactly one CSP, the child policy', () => {
    const csps = headersFor(CHILD_PATH, CSP_HEADER);

    expect(csps).toHaveLength(1);
    expect(parseCsp(csps[0])).toEqual(CHILD_CSP_DIRECTIVES);
  });

  it('makes the child policy the injected artifact policy plus frame-ancestors', () => {
    const childPolicy = parseCsp(headersFor(CHILD_PATH, CSP_HEADER)[0]);

    expect(childPolicy.filter(([name]) => name !== 'frame-ancestors')).toEqual(
      parseCsp(injectedArtifactCsp())
    );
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

  it('serves a child.html that loads nothing and whose only script is its inline loader', () => {
    const html = readFileSync(CHILD_HTML_PATH, 'utf8');

    expect(html).not.toMatch(/\s(src|href|style)=/i);
    expect(html).not.toMatch(/<(base|link|style)[\s>]/i);
    expect(html.match(/<script\b[^>]*>/gi)).toEqual(['<script>']);
  });
});

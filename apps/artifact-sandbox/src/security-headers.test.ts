import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { injectCsp, injectScriptlessCsp } from './inject-csp';
import { CHILD_PAGE_PATHS } from './shim';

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
const CHILD_HTML_PATH = resolve(APP_ROOT, `public${CHILD_PAGE_PATHS.scripted}`);
const SCRIPTLESS_HTML_PATH = resolve(
  APP_ROOT,
  `public${CHILD_PAGE_PATHS.scriptless}`
);

const ALL_ROUTES_SOURCE = '/(.*)';
const ALL_BUT_CHILD_PAGES_SOURCE = '/((?!v1/(?:child|scriptless)\\.html$).*)';
const FRAME_PATH = '/v1/frame.html';
const CSP_HEADER = 'Content-Security-Policy';
const APP_ORIGINS = ['https://knowtis.app', 'capacitor://localhost'];
const DNS_PREFETCH_OFF: VercelHeader = {
  key: 'X-DNS-Prefetch-Control',
  value: 'off',
};

const SHIM_CSP_DIRECTIVES: CspDirectives = [
  ['default-src', ["'none'"]],
  ['script-src', ["'self'"]],
  ['style-src', ["'self'"]],
  ['frame-src', ["'self'"]],
  ['frame-ancestors', APP_ORIGINS],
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
  ['webrtc', ["'block'"]],
  ['frame-ancestors', ["'self'", ...APP_ORIGINS]],
];

function loaderHash(path: string): string {
  const scripts = [
    ...readFileSync(path, 'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g),
  ];
  expect(scripts).toHaveLength(1);
  const digest = createHash('sha256')
    .update(scripts[0]?.[1] ?? '', 'utf8')
    .digest('base64');
  return `'sha256-${digest}'`;
}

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

function injectedPolicy(document: string): CspDirectives {
  return parseCsp(
    new DOMParser()
      .parseFromString(document, 'text/html')
      .head.firstElementChild?.getAttribute('content') ?? undefined
  );
}

function without(policy: CspDirectives, ...names: string[]): CspDirectives {
  return policy.filter(([name]) => !names.includes(name));
}

describe('artifact sandbox security headers (apps/artifact-sandbox/vercel.json)', () => {
  it('sends exactly these rules: no-referrer and nosniff everywhere, the shim CSP everywhere but the two child pages, each child page its own CSP and DNS prefetching off, and no-store on all three pages', () => {
    expect(headerRules()).toEqual([
      {
        source: ALL_ROUTES_SOURCE,
        headers: [
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
        ],
      },
      {
        source: ALL_BUT_CHILD_PAGES_SOURCE,
        headers: [{ key: CSP_HEADER, value: expect.any(String) }],
      },
      {
        source: FRAME_PATH,
        headers: [{ key: 'Cache-Control', value: 'no-store' }],
      },
      {
        source: CHILD_PAGE_PATHS.scripted,
        headers: [
          { key: CSP_HEADER, value: expect.any(String) },
          DNS_PREFETCH_OFF,
          { key: 'Cache-Control', value: 'no-store' },
        ],
      },
      {
        source: CHILD_PAGE_PATHS.scriptless,
        headers: [
          { key: CSP_HEADER, value: expect.any(String) },
          DNS_PREFETCH_OFF,
          { key: 'Cache-Control', value: 'no-store' },
        ],
      },
    ]);
  });

  it.each([
    FRAME_PATH,
    '/assets/frame-1a2b3c.js',
    '/missing',
    `${CHILD_PAGE_PATHS.scripted}x`,
    `${CHILD_PAGE_PATHS.scripted}/x`,
    `${CHILD_PAGE_PATHS.scriptless}.map`,
  ])('gives %s exactly one CSP, the shim policy', (path) => {
    const csps = headersFor(path, CSP_HEADER);

    expect(csps).toHaveLength(1);
    expect(parseCsp(csps[0])).toEqual(SHIM_CSP_DIRECTIVES);
  });

  it('gives child.html exactly one CSP, the child policy', () => {
    const csps = headersFor(CHILD_PAGE_PATHS.scripted, CSP_HEADER);

    expect(csps).toHaveLength(1);
    expect(parseCsp(csps[0])).toEqual(CHILD_CSP_DIRECTIVES);
  });

  it('makes the child policy the injected artifact policy plus frame-ancestors', () => {
    const childPolicy = parseCsp(
      headersFor(CHILD_PAGE_PATHS.scripted, CSP_HEADER)[0]
    );

    expect(without(childPolicy, 'frame-ancestors')).toEqual(
      injectedPolicy(injectCsp(''))
    );
  });

  it('gives scriptless.html exactly one CSP: the injected scriptless policy, the same frame-ancestors, and a script-src that allows only its loader, by the hash of the served file', () => {
    const csps = headersFor(CHILD_PAGE_PATHS.scriptless, CSP_HEADER);
    expect(csps).toHaveLength(1);
    const policy = parseCsp(csps[0]);

    expect(policy).toContainEqual([
      'script-src',
      [loaderHash(SCRIPTLESS_HTML_PATH)],
    ]);
    expect(policy).toContainEqual([
      'frame-ancestors',
      ["'self'", ...APP_ORIGINS],
    ]);
    expect(without(policy, 'script-src', 'frame-ancestors')).toEqual(
      without(injectedPolicy(injectScriptlessCsp('')), 'script-src')
    );
  });

  it('serves the same loader page on both child paths, so the hash pins the loader that scripted renders run too', () => {
    expect(readFileSync(SCRIPTLESS_HTML_PATH, 'utf8')).toBe(
      readFileSync(CHILD_HTML_PATH, 'utf8')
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

  it.each([CHILD_HTML_PATH, SCRIPTLESS_HTML_PATH])(
    'serves %s loading nothing, with its inline loader as the only script',
    (path) => {
      const html = readFileSync(path, 'utf8');

      expect(html).not.toMatch(/\s(src|href|style)=/i);
      expect(html).not.toMatch(/<(base|link|style)[\s>]/i);
      expect(html.match(/<script\b[^>]*>/gi)).toEqual(['<script>']);
    }
  );
});

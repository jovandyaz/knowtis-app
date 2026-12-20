import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { childDocumentMessage, writtenMessage } from './bridge-protocol';
import { injectFrameRuntime, injectScriptlessCsp } from './inject-csp';

const NONCE = '0123456789abcdef0123456789abcdef';
const HINT_HOST = 'hint.example';
const KEPT_STYLESHEET =
  '<link rel="stylesheet" href="data:text/css,p%7Bmargin:0%7D">';
const HINTED_MARKUP: [string, string][] = [
  ['dns-prefetch', `<link rel="dns-prefetch" href="//${HINT_HOST}">`],
  ['preconnect', `<link rel="preconnect" href="https://${HINT_HOST}">`],
  ['prefetch', `<link rel="prefetch" href="https://${HINT_HOST}/next">`],
  ['prerender', `<link rel="prerender" href="https://${HINT_HOST}/page">`],
  ['preload', `<link rel="preload" as="image" href="https://${HINT_HOST}/a">`],
  [
    'modulepreload',
    `<link rel="modulepreload" href="https://${HINT_HOST}/m.js">`,
  ],
  ['a mixed-case rel', `<LINK REL="PreConnect" HREF="https://${HINT_HOST}">`],
  [
    'a hint among other rel tokens',
    `<link rel="stylesheet\tDNS-Prefetch  icon" href="//${HINT_HOST}">`,
  ],
  [
    'a hint in the body',
    `<span>text</span><link rel="preconnect" href="https://${HINT_HOST}">`,
  ],
  [
    'a hint inside a template',
    `<template><p>t</p><link rel="preconnect" href="https://${HINT_HOST}"></template>`,
  ],
  [
    'a hint inside a nested template',
    `<template><template><link rel="dns-prefetch" href="//${HINT_HOST}"></template></template>`,
  ],
  [
    'a hint inside noscript',
    `<noscript><link rel="preconnect" href="https://${HINT_HOST}"></noscript>`,
  ],
  [
    'a hint that a noscript attribute hides from a scripting-disabled parse, in the head',
    `<noscript><p title="</noscript><link rel=preconnect href=https://${HINT_HOST}>"></p></noscript>`,
  ],
  [
    'a hint that a noscript attribute hides from a scripting-disabled parse, in the body',
    `<span>text</span><noscript><p title="</noscript><link rel=preconnect href=https://${HINT_HOST}>"></p></noscript>`,
  ],
  [
    'a hint that only appears once the markup is serialized and parsed again',
    `<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;/mglyph&gt;&lt;link&#9;rel=preconnect&#9;href=https://${HINT_HOST}&gt;">`,
  ],
  [
    'a hint inside svg',
    `<svg><link rel="preconnect" href="https://${HINT_HOST}"></link></svg>`,
  ],
];
const FRAME_SELECTOR = 'iframe, frame, object, embed';
const FRAMED_MARKUP: [string, string][] = [
  ['an empty iframe', '<iframe></iframe>'],
  [
    'an iframe with srcdoc',
    '<iframe srcdoc="<script>parent.framed = true</script>"></iframe>',
  ],
  [
    'an iframe with a javascript: URL',
    '<iframe src="javascript:parent.framed = true"></iframe>',
  ],
  ['an uppercase IFRAME', '<IFRAME SRCDOC="<p>framed</p>"></IFRAME>'],
  ['an object', '<object data="data:text/html,framed"></object>'],
  ['an embed', '<embed src="data:text/html,framed">'],
  [
    'an iframe inside a template',
    '<template><p>t</p><iframe></iframe></template>',
  ],
  [
    'an iframe inside a nested template',
    '<template><template><object></object></template></template>',
  ],
  [
    'an iframe inside svg foreignObject',
    '<svg><foreignObject><iframe></iframe></foreignObject></svg>',
  ],
  [
    'an iframe in an open declarative shadow root',
    '<div><template shadowrootmode="open"><iframe srcdoc="x"></iframe></template></div>',
  ],
  [
    'an iframe in a closed declarative shadow root',
    '<div><template shadowrootmode="closed"><iframe></iframe></template></div>',
  ],
  [
    'an iframe in a legacy declarative shadow root',
    '<div><template shadowroot="open"><iframe></iframe></template></div>',
  ],
  [
    'an embed that only appears once the markup is serialized and parsed again',
    '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;/mglyph&gt;&lt;embed&#9;src=data:,framed&gt;">',
  ],
];
const ARTIFACT =
  '<!doctype html><html><head><title>Artifact</title></head><body><p>Artifact</p><script>window.artifactRan = true;</script></body></html>';
const SUPPRESSING_ARTIFACT = `<p>Artifact</p><script>
  window.artifactRan = true;
  window.setTimeout = () => 0;
  window.addEventListener('load', (event) => event.stopImmediatePropagation(), true);
  window.addEventListener = () => undefined;
</script>`;

const PAGES = ['child.html', 'scriptless.html'].map((name) => ({
  name,
  html: readFileSync(
    resolve(import.meta.dirname, '../public/v1', name),
    'utf8'
  ),
}));

let frame: HTMLIFrameElement;

function childWindow(): Window {
  const child = frame.contentWindow;
  if (child === null) {
    throw new Error('the child frame has no window');
  }
  return child;
}

function childDocument(): Document {
  return childWindow().document;
}

function deliver(
  data: unknown,
  source: MessageEventSource | null = childWindow().parent
): void {
  childWindow().dispatchEvent(new MessageEvent('message', { data, source }));
}

function documentMessage(html: string): unknown {
  return childDocumentMessage(html, NONCE);
}

function expectLoaderStillShown(): void {
  expect(childDocument().body.children).toHaveLength(0);
  expect(Reflect.get(childWindow(), 'artifactRan')).toBeUndefined();
}

function hintedArtifact(markup: string): string {
  return `<title>Artifact</title>${markup}<output id="marker">Artifact</output><script>window.artifactRan = true;</script>`;
}

function expectHintedArtifactShown(): void {
  expect(childDocument().title).toBe('Artifact');
  expect(childDocument().getElementById('marker')?.textContent).toBe(
    'Artifact'
  );
  expect(Reflect.get(childWindow(), 'artifactRan')).toBe(true);
}

function linkRels(root: Document | DocumentFragment): (string | null)[] {
  return [
    ...[...root.querySelectorAll('link')].map((link) =>
      link.getAttribute('rel')
    ),
    ...[...root.querySelectorAll('template')].flatMap((template) =>
      linkRels(template.content)
    ),
  ];
}

function frames(root: Document | DocumentFragment): Element[] {
  return [
    ...root.querySelectorAll(FRAME_SELECTOR),
    ...[...root.querySelectorAll('template')].flatMap((template) =>
      frames(template.content)
    ),
  ];
}

function declarativeRoots(root: Document | DocumentFragment): Element[] {
  return [
    ...root.querySelectorAll('template[shadowrootmode], template[shadowroot]'),
    ...[...root.querySelectorAll('template')].flatMap((template) =>
      declarativeRoots(template.content)
    ),
  ];
}

function expectArtifactShown(): void {
  expect(childDocument().title).toBe('Artifact');
  expect(childDocument().body.querySelector('p')?.textContent).toBe('Artifact');
  expect(Reflect.get(childWindow(), 'artifactRan')).toBe(true);
}

describe.each(PAGES)('$name loader', ({ html }) => {
  beforeEach(() => {
    frame = document.createElement('iframe');
    document.body.append(frame);
    const loader = childDocument();
    loader.open();
    loader.write(html);
    loader.close();
  });

  afterEach(() => {
    frame.remove();
    vi.restoreAllMocks();
  });

  it('writes the artifact from a document message sent by its parent', () => {
    deliver(documentMessage(ARTIFACT));

    expectArtifactShown();
  });

  it.each<[string, unknown]>([
    ['a string', ARTIFACT],
    ['null', null],
    [
      'another type',
      { ...childDocumentMessage(ARTIFACT, NONCE), type: 'render' },
    ],
    [
      'another version',
      { ...childDocumentMessage(ARTIFACT, NONCE), version: 2 },
    ],
    [
      'a non-string html',
      { ...childDocumentMessage(ARTIFACT, NONCE), html: 42 },
    ],
    [
      'no nonce',
      { type: 'knowtis-sandbox:document', version: 1, html: ARTIFACT },
    ],
    [
      'a non-string nonce',
      { ...childDocumentMessage(ARTIFACT, NONCE), nonce: 7 },
    ],
  ])(
    'ignores %s from its parent, then still accepts a document message',
    (_case, data) => {
      deliver(data);
      expectLoaderStillShown();

      deliver(documentMessage(ARTIFACT));
      expectArtifactShown();
    }
  );

  it.each<[string, () => MessageEventSource | null]>([
    ['its own window', childWindow],
    ['no window', () => null],
  ])(
    'ignores a document message from %s, then still accepts one from its parent',
    (_case, source) => {
      deliver(documentMessage(ARTIFACT), source());
      expectLoaderStillShown();

      deliver(documentMessage(ARTIFACT));
      expectArtifactShown();
    }
  );

  it('writes only the first document message', () => {
    deliver(documentMessage(ARTIFACT));
    deliver(
      childDocumentMessage('<title>Second</title><p>Second</p>', 'f'.repeat(32))
    );

    expectArtifactShown();
  });

  it('confirms the nonce to its parent once the written artifact has loaded, and never writes the nonce into it', async () => {
    const toShim = vi.spyOn(childWindow().parent, 'postMessage');

    deliver(documentMessage(ARTIFACT));

    await vi.waitFor(() =>
      expect(toShim.mock.calls).toEqual([[writtenMessage(NONCE), '*']])
    );
    expect(childDocument().documentElement.outerHTML).not.toContain(NONCE);
  });

  it.each(HINTED_MARKUP)('writes the artifact without %s', (_case, markup) => {
    deliver(documentMessage(hintedArtifact(`${KEPT_STYLESHEET}${markup}`)));

    expectHintedArtifactShown();
    expect(linkRels(childDocument())).toEqual(['stylesheet']);
    expect(childDocument().querySelectorAll('noscript')).toHaveLength(0);
  });

  it.each(FRAMED_MARKUP)('writes the artifact without %s', (_case, markup) => {
    deliver(documentMessage(hintedArtifact(markup)));

    expectHintedArtifactShown();
    expect(frames(childDocument())).toEqual([]);
    expect(Reflect.get(childWindow(), 'framed')).toBeUndefined();
  });

  it.each([
    ['an open declarative shadow root', 'shadowrootmode="open"'],
    ['a closed declarative shadow root', 'shadowrootmode="closed"'],
    ['a legacy declarative shadow root', 'shadowroot="open"'],
    [
      'a declarative shadow root inside a template',
      'shadowrootmode="open"',
      '<template>',
    ],
  ])('writes the artifact without %s', (_case, attribute, wrapper = '') => {
    deliver(
      documentMessage(
        hintedArtifact(
          `${wrapper}<div><template ${attribute}><p>shadow</p></template></div>${wrapper === '' ? '' : '</template>'}`
        )
      )
    );

    expectHintedArtifactShown();
    expect(declarativeRoots(childDocument())).toEqual([]);
  });

  it('writes a frameset artifact without its frames', () => {
    deliver(
      documentMessage(
        '<frameset><frame src="about:blank"><frame srcdoc="framed"></frameset>'
      )
    );

    expect(childDocument().querySelector('frameset')).not.toBeNull();
    expect(frames(childDocument())).toEqual([]);
  });

  it('keeps a link whose rel only contains a hint name inside a longer token', () => {
    deliver(
      documentMessage(
        hintedArtifact('<link rel="preconnected x-preload" href="data:,">')
      )
    );

    expectHintedArtifactShown();
    expect(linkRels(childDocument())).toEqual(['preconnected x-preload']);
  });

  it.each([
    ['a scripted render, with the runtime', injectFrameRuntime, 2],
    ['a scripts-off render', injectScriptlessCsp, 1],
  ])(
    'keeps what the shim injected first in the head of %s',
    (_case, inject, injectedElements) => {
      const injected = inject(
        `<link rel="preconnect" href="https://${HINT_HOST}"><title>Artifact</title><p>Artifact</p>`
      );
      const injectedHead = [
        ...new DOMParser().parseFromString(injected, 'text/html').head.children,
      ]
        .slice(0, injectedElements)
        .map((element) => element.outerHTML);

      deliver(documentMessage(injected));

      const head = [...childDocument().head.children].map(
        (element) => element.outerHTML
      );
      expect(head.slice(0, injectedElements)).toEqual(injectedHead);
      expect(head[0]).toContain('http-equiv="Content-Security-Policy"');
      expect(linkRels(childDocument())).toEqual([]);
    }
  );

  it('still confirms when the artifact replaces setTimeout and addEventListener and stops every later load listener', async () => {
    const toShim = vi.spyOn(childWindow().parent, 'postMessage');

    deliver(documentMessage(SUPPRESSING_ARTIFACT));

    await vi.waitFor(() =>
      expect(toShim.mock.calls).toEqual([[writtenMessage(NONCE), '*']])
    );
  });
});

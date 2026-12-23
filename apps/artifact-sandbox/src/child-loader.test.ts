import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  MessageChannel,
  receiveMessageOnPort,
  type MessagePort as NodeMessagePort,
} from 'node:worker_threads';

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { RESOURCE_HINT_RELS } from '@knowtis/shared-types';

import {
  aliveMessage,
  childDocumentMessage,
  probeMessage,
  writtenMessage,
} from './bridge-protocol';
import {
  injectFrameRuntime,
  injectScriptlessCsp,
  RUNTIME_PORT_PROPERTY,
} from './inject-csp';

const HINT_HOST = 'hint.example';
const KEPT_STYLESHEET =
  '<link rel="stylesheet" href="data:text/css,p%7Bmargin:0%7D">';
const HINTED_MARKUP: [string, string][] = [
  ...RESOURCE_HINT_RELS.map((rel): [string, string] => [
    rel,
    `<link rel="${rel}" href="https://${HINT_HOST}/">`,
  ]),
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
const REFRESH_SELECTOR = 'meta[http-equiv="refresh" i]';
const REFRESH_MARKUP: [string, string][] = [
  [
    'a meta refresh to a sandbox path',
    '<meta http-equiv="refresh" content="0;url=/v1/child.html">',
  ],
  [
    'an uppercase META REFRESH',
    '<META HTTP-EQUIV="REFRESH" CONTENT="0;URL=/v1/scriptless.html">',
  ],
  [
    'a meta refresh that breaks out of svg',
    '<svg><meta http-equiv="Refresh" content="0;url=/v1/child.html"></svg>',
  ],
  [
    'a meta refresh inside a template',
    '<template><meta http-equiv="refresh" content="0"></template>',
  ],
  [
    'a meta refresh that only appears once the markup is serialized and parsed again',
    '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;/mglyph&gt;&lt;meta&#9;http-equiv=refresh&#9;content=0&gt;">',
  ],
];
const LEADING_NEWLINES: [string, string, string][] = [
  [
    'a pre that starts with five newlines',
    '<pre id="kept">\n\n\n\n\nhello</pre>',
    '\n\n\n\nhello',
  ],
  [
    'a pre that starts with a blank line',
    '<pre id="kept">\n\nhello</pre>',
    '\nhello',
  ],
  [
    'a textarea that starts with a blank line',
    '<textarea id="kept">\n\nhello</textarea>',
    '\nhello',
  ],
  [
    'a listing that starts with a blank line',
    '<listing id="kept">\n\nhello</listing>',
    '\nhello',
  ],
  [
    'an svg textarea that starts with a newline',
    '<svg><textarea id="kept">\nhello</textarea></svg>',
    '\nhello',
  ],
];
const UNSETTLED_ERROR = /markup kept changing/;
const ARTIFACT =
  '<!doctype html><html><head><title>Artifact</title></head><body><p>Artifact</p><script>window.artifactRan = true;</script></body></html>';
const SUPPRESSING_ARTIFACT = `<p>Artifact</p><script>
  window.artifactRan = true;
  window.setTimeout = () => 0;
  window.addEventListener('load', (event) => event.stopImmediatePropagation(), true);
  window.addEventListener = () => undefined;
  Reflect.apply = () => undefined;
</script>`;
const PORT_PROBE = `<script>window.portSeen = ${JSON.stringify(RUNTIME_PORT_PROPERTY)} in window;</script>`;
const TAMPERING_ARTIFACT = `<p>Artifact</p><script>
  tamperWithThePort();
  Reflect.apply = () => undefined;
  window.artifactRan = true;
</script>`;

const PAGES = ['child.html', 'scriptless.html'].map((name) => ({
  name,
  html: readFileSync(
    resolve(import.meta.dirname, '../public/v1', name),
    'utf8'
  ),
}));

let frame: HTMLIFrameElement;
let renderChannel: MessageChannel;
let portEventPrototype: { readonly data: unknown };

// Node's ports dispatch an event class of their own, not jsdom's, so only a received event
// shows which data getter a handler that read the event would run.
async function receivedEventPrototype(): Promise<{ readonly data: unknown }> {
  const { port1, port2 } = new MessageChannel();
  const event = await new Promise<Event>((resolve) => {
    port2.addEventListener('message', resolve, { once: true });
    port2.start();
    port1.postMessage(null);
  });
  port1.close();
  port2.close();
  return Object.getPrototypeOf(event) as { readonly data: unknown };
}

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

// jsdom has no MessagePort, so Node's ports stand in for the transferred one;
// the loader and the runtime only call postMessage, addEventListener and start on it.
function asDomPort(port: NodeMessagePort): MessagePort {
  return port as unknown as MessagePort;
}

interface Delivery {
  source?: MessageEventSource | null;
  ports?: NodeMessagePort[];
}

function deliver(
  data: unknown,
  {
    source = childWindow().parent,
    ports = [renderChannel.port2],
  }: Delivery = {}
): void {
  childWindow().dispatchEvent(
    new MessageEvent('message', { data, source, ports: ports.map(asDomPort) })
  );
}

function documentMessage(html: string): unknown {
  return childDocumentMessage(html);
}

function onPort(): unknown[] {
  const messages: unknown[] = [];
  for (
    let next = receiveMessageOnPort(renderChannel.port1);
    next !== undefined;
    next = receiveMessageOnPort(renderChannel.port1)
  ) {
    messages.push(next.message);
  }
  return messages;
}

async function nextOnPort(count: number): Promise<unknown[]> {
  const messages: unknown[] = [];
  await vi.waitFor(() => {
    messages.push(...onPort());
    expect(messages).toHaveLength(count);
  });
  return messages;
}

function probe(): void {
  renderChannel.port1.postMessage(probeMessage());
}

// What an artifact that replaced MessagePort.prototype and the MessageEvent data getter
// in its realm would make every later lookup on the transferred port find.
function tamperWithThePort(): void {
  const port = renderChannel.port2;
  const ignored = (): undefined => undefined;
  vi.spyOn(port, 'postMessage').mockImplementation(ignored);
  vi.spyOn(port, 'addEventListener').mockImplementation(ignored);
  vi.spyOn(port, 'start').mockImplementation(ignored);
  vi.spyOn(portEventPrototype, 'data', 'get').mockImplementation(() => {
    throw new Error('the artifact owns the data getter');
  });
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

function refreshes(root: Document | DocumentFragment): Element[] {
  return [
    ...root.querySelectorAll(REFRESH_SELECTOR),
    ...[...root.querySelectorAll('template')].flatMap((template) =>
      refreshes(template.content)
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

function openLoader(
  html: string,
  prepare: (child: Window & typeof globalThis) => void = () => undefined
): void {
  frame = document.createElement('iframe');
  document.body.append(frame);
  prepare(childWindow() as Window & typeof globalThis);
  const loader = childDocument();
  loader.open();
  loader.write(html);
  loader.close();
}

// Each parse adds an element, so serializing never reproduces the input.
function neverSettlingParser(child: Window & typeof globalThis): void {
  class NeverSettlingParser extends child.DOMParser {
    override parseFromString(
      markup: string,
      type: DOMParserSupportedType
    ): Document {
      const parsed = super.parseFromString(markup, type);
      parsed.body.append(parsed.createElement('p'));
      return parsed;
    }
  }
  Reflect.set(child, 'DOMParser', NeverSettlingParser);
}

beforeAll(async () => {
  portEventPrototype = await receivedEventPrototype();
});

describe.each(PAGES)('$name loader', ({ html }) => {
  beforeEach(() => {
    renderChannel = new MessageChannel();
    openLoader(html);
  });

  afterEach(() => {
    frame.remove();
    renderChannel.port1.close();
    renderChannel.port2.close();
    vi.restoreAllMocks();
  });

  it('writes the artifact from a document message sent by its parent', () => {
    deliver(documentMessage(ARTIFACT));

    expectArtifactShown();
  });

  it.each<[string, unknown]>([
    ['a string', ARTIFACT],
    ['null', null],
    ['another type', { ...childDocumentMessage(ARTIFACT), type: 'render' }],
    ['another version', { ...childDocumentMessage(ARTIFACT), version: 2 }],
    ['a non-string html', { ...childDocumentMessage(ARTIFACT), html: 42 }],
  ])(
    'ignores %s from its parent, then still accepts a document message',
    (_case, data) => {
      deliver(data);
      expectLoaderStillShown();

      deliver(documentMessage(ARTIFACT));
      expectArtifactShown();
    }
  );

  it.each<[string, () => Delivery]>([
    ['its own window', () => ({ source: childWindow() })],
    ['no window', () => ({ source: null })],
    ['its parent, without a port', () => ({ ports: [] })],
    [
      'its parent, with two ports',
      () => ({ ports: [renderChannel.port2, new MessageChannel().port1] }),
    ],
  ])(
    'ignores a document message from %s, then still accepts one from its parent with one port',
    (_case, delivery) => {
      deliver(documentMessage(ARTIFACT), delivery());
      expectLoaderStillShown();

      deliver(documentMessage(ARTIFACT));
      expectArtifactShown();
    }
  );

  it('writes a minimal document when the markup still changes after the last pass, then confirms and reports an error', async () => {
    frame.remove();
    openLoader(html, neverSettlingParser);

    deliver(documentMessage(ARTIFACT));

    expect(childDocument().compatMode).toBe('CSS1Compat');
    expect(childDocument().querySelectorAll('head *, body *')).toHaveLength(0);
    expect(childDocument().documentElement?.textContent ?? '').toBe('');
    expect(Reflect.get(childWindow(), 'artifactRan')).toBeUndefined();
    await vi.waitFor(() =>
      expect(onPort()).toEqual([
        writtenMessage(),
        { type: 'error', message: expect.stringMatching(UNSETTLED_ERROR) },
      ])
    );
  });

  it.each(LEADING_NEWLINES)(
    'writes %s with the text a browser shows for it',
    (_case, markup, text) => {
      deliver(documentMessage(hintedArtifact(markup)));

      expectHintedArtifactShown();
      expect(childDocument().getElementById('kept')?.textContent).toBe(text);
    }
  );

  it('keeps the leading blank line of a pre inside a template', () => {
    deliver(
      documentMessage(
        hintedArtifact('<template id="kept"><pre>\n\nhello</pre></template>')
      )
    );

    expectHintedArtifactShown();
    expect(
      childDocument()
        .querySelector<HTMLTemplateElement>('template#kept')
        ?.content.querySelector('pre')?.textContent
    ).toBe('\nhello');
  });

  it('writes only the first document message', () => {
    deliver(documentMessage(ARTIFACT));
    deliver(documentMessage('<title>Second</title><p>Second</p>'));

    expectArtifactShown();
  });

  it('confirms the render on the transferred port once the written artifact has loaded, and posts nothing to its parent', async () => {
    const toParent = vi.spyOn(childWindow().parent, 'postMessage');

    deliver(documentMessage(ARTIFACT));

    await vi.waitFor(() => expect(onPort()).toEqual([writtenMessage()]));
    expect(toParent).not.toHaveBeenCalled();
  });

  it('hands the port to the runtime through a window property that no artifact script sees and that is gone once written', async () => {
    Reflect.set(
      childWindow(),
      'ResizeObserver',
      class {
        observe(): void {}
      }
    );

    deliver(
      documentMessage(injectFrameRuntime(`<p>Artifact</p>${PORT_PROBE}`))
    );

    await vi.waitFor(() =>
      expect(onPort()).toEqual([writtenMessage(), { type: 'ready' }])
    );
    expect(Reflect.get(childWindow(), 'portSeen')).toBe(false);
    expect(RUNTIME_PORT_PROPERTY in childWindow()).toBe(false);
  });

  it('removes the port property after writing an artifact without the runtime', () => {
    deliver(documentMessage(`<p>Artifact</p>${PORT_PROBE}`));

    expect(Reflect.get(childWindow(), 'portSeen')).toBe(true);
    expect(RUNTIME_PORT_PROPERTY in childWindow()).toBe(false);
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

  it.each(REFRESH_MARKUP)('writes the artifact without %s', (_case, markup) => {
    deliver(documentMessage(hintedArtifact(markup)));

    expectHintedArtifactShown();
    expect(refreshes(childDocument())).toEqual([]);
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

  it('still confirms when the artifact replaces setTimeout, addEventListener and Reflect.apply and stops every later load listener', async () => {
    deliver(documentMessage(SUPPRESSING_ARTIFACT));

    await vi.waitFor(() => expect(onPort()).toEqual([writtenMessage()]));
  });

  it('answers every probe on the port, from before the written document has loaded until after, and posts nothing to its parent', async () => {
    const toParent = vi.spyOn(childWindow().parent, 'postMessage');

    deliver(documentMessage(ARTIFACT));
    probe();
    expect(await nextOnPort(2)).toEqual(
      expect.arrayContaining([writtenMessage(), aliveMessage()])
    );
    probe();
    probe();

    expect(await nextOnPort(2)).toEqual([aliveMessage(), aliveMessage()]);
    expect(toParent).not.toHaveBeenCalled();
  });

  it('keeps answering beside a message handler that the frame runtime could set on the port', async () => {
    deliver(documentMessage(ARTIFACT));
    expect(await nextOnPort(1)).toEqual([writtenMessage()]);
    const runtimeHandler = vi.fn();
    asDomPort(renderChannel.port2).onmessage = runtimeHandler;

    probe();

    expect(await nextOnPort(1)).toEqual([aliveMessage()]);
    expect(runtimeHandler).toHaveBeenCalledOnce();
  });

  it("still answers when the artifact replaces Reflect.apply and the port's postMessage, addEventListener and start, and makes reading a message event throw", async () => {
    frame.remove();
    openLoader(html, (child) =>
      Reflect.set(child, 'tamperWithThePort', tamperWithThePort)
    );

    deliver(documentMessage(TAMPERING_ARTIFACT));
    expect(Reflect.get(childWindow(), 'artifactRan')).toBe(true);
    expect(await nextOnPort(1)).toEqual([writtenMessage()]);
    probe();

    expect(await nextOnPort(1)).toEqual([aliveMessage()]);
  });
});

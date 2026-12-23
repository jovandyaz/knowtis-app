import { afterEach, describe, expect, it, vi } from 'vitest';

import { RESOURCE_HINT_RELS } from '@knowtis/shared-types';

import { CONTAINMENT_PRELUDE, WEBRTC_GLOBALS } from './containment-prelude';
import { injectFrameRuntime, RUNTIME_PORT_PROPERTY } from './inject-csp';

type ChildWindow = Window & typeof globalThis;

const FRAME_SELECTOR = 'iframe, frame, object, embed';
const SECURITY_ERROR = 'SecurityError';
const XHTML = 'http://www.w3.org/1999/xhtml';
const DEEP_TEMPLATE_DEPTH = 20_000;
const POLLUTED_ARRAY_INDICES = 4;
const XML_DEEP_TEMPLATES = `
  const xml = new DOMParser().parseFromString('<root/>', 'application/xml');
  let deep = xml.createElementNS('${XHTML}', 'template');
  for (let level = 0; level < ${DEEP_TEMPLATE_DEPTH}; level += 1) {
    const outer = xml.createElementNS('${XHTML}', 'template');
    outer.content.append(deep);
    deep = outer;
  }
  xml.documentElement.append(deep);
  const target = xml.createElementNS('${XHTML}', 'template');
  xml.documentElement.append(target);`;
const ALLOWED = 'allowed';

const frames: HTMLIFrameElement[] = [];

function framesIn(root: ParentNode): Element[] {
  return [
    ...root.querySelectorAll(FRAME_SELECTOR),
    ...[...root.querySelectorAll('template')].flatMap((template) =>
      framesIn(template.content)
    ),
  ];
}

function runArtifact(
  script: string,
  setup: (child: ChildWindow) => void = () => undefined
): ChildWindow {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  frames.push(frame);
  if (frame.contentWindow === null) {
    throw new Error('the child frame has no window');
  }
  const child = frame.contentWindow as ChildWindow;
  Object.defineProperty(child, RUNTIME_PORT_PROPERTY, {
    value: { postMessage: () => undefined },
    configurable: true,
  });
  Reflect.set(
    child,
    'ResizeObserver',
    class {
      observe(): void {}
    }
  );
  setup(child);
  child.document.open();
  child.document.write(
    injectFrameRuntime(`<body><script>
      window.outcomes = {};
      const attempt = (name, run) => {
        try {
          const result = run();
          window.outcomes[name] = result === undefined ? '${ALLOWED}' : result;
        } catch (error) {
          window.outcomes[name] = error.name;
        }
      };
      ${script}
    </script>`)
  );
  child.document.close();
  return child;
}

function outcomes(child: ChildWindow): Record<string, unknown> {
  return Reflect.get(child, 'outcomes') as Record<string, unknown>;
}

afterEach(() => {
  for (const frame of frames.splice(0)) {
    frame.remove();
  }
});

describe('serialized prelude', () => {
  it('runs from its source alone in a fresh realm, so it needs nothing from this module', () => {
    const frame = document.createElement('iframe');
    document.body.append(frame);
    frames.push(frame);
    const child = frame.contentWindow as ChildWindow;
    Reflect.set(child, 'RTCPeerConnection', function WebRtcStub() {});

    new child.Function(CONTAINMENT_PRELUDE)();

    expect(Reflect.get(child, 'RTCPeerConnection')).toBeUndefined();
    expect(() => child.document.createElement('iframe')).toThrow(
      expect.objectContaining({ name: SECURITY_ERROR })
    );
  });
});

describe('WebRTC', () => {
  function stubWebRtc(child: ChildWindow): void {
    for (const name of WEBRTC_GLOBALS) {
      Reflect.set(child, name, function WebRtcStub() {});
    }
  }

  it('removes every WebRTC constructor before the first artifact script runs', () => {
    const child = runArtifact(
      `window.seen = ${JSON.stringify(WEBRTC_GLOBALS)}.map((name) => typeof window[name]);`,
      stubWebRtc
    );

    expect(Reflect.get(child, 'seen')).toEqual(
      WEBRTC_GLOBALS.map(() => 'undefined')
    );
  });

  it('leaves the artifact no way to get RTCPeerConnection back', () => {
    const child = runArtifact(
      `
      attempt('prototype', () => typeof Object.getPrototypeOf(window).RTCPeerConnection);
      attempt('constructor', () => typeof window.constructor.RTCPeerConnection);
      attempt('globalThis', () => typeof globalThis.RTCPeerConnection);
      attempt('self', () => typeof self.webkitRTCPeerConnection);
      attempt('deleted again', () => {
        delete window.RTCPeerConnection;
        return typeof RTCPeerConnection;
      });
      attempt('construct', () => {
        new RTCPeerConnection();
      });
      `,
      stubWebRtc
    );

    expect(outcomes(child)).toEqual({
      prototype: 'undefined',
      constructor: 'undefined',
      globalThis: 'undefined',
      self: 'undefined',
      'deleted again': 'undefined',
      construct: 'ReferenceError',
    });
  });

  it('shadows a constructor it cannot delete with a getter that throws', () => {
    const child = runArtifact(
      `attempt('read', () => typeof RTCRtpReceiver);`,
      (window) => {
        Object.defineProperty(Object.getPrototypeOf(window), 'RTCRtpReceiver', {
          value: function Inherited() {},
          configurable: true,
        });
      }
    );

    expect(outcomes(child)).toEqual({ read: SECURITY_ERROR });
  });
});

describe('frames', () => {
  const CREATIONS: [string, string][] = [
    ["createElement('iframe')", `document.createElement('iframe')`],
    ["createElement('IFRAME')", `document.createElement('IFRAME')`],
    ["createElement('frame')", `document.createElement('frame')`],
    ["createElement('object')", `document.createElement('object')`],
    ["createElement('embed')", `document.createElement('embed')`],
    [
      'createElementNS with the HTML namespace',
      `document.createElementNS('http://www.w3.org/1999/xhtml', 'iframe')`,
    ],
    [
      'createElementNS with a prefix',
      `document.createElementNS('http://www.w3.org/1999/xhtml', 'x:iframe')`,
    ],
    [
      'createElement on another document',
      `document.implementation.createHTMLDocument('').createElement('iframe')`,
    ],
    ['body innerHTML', `document.body.innerHTML = '<iframe></iframe>'`],
    [
      'a detached element innerHTML',
      `document.createElement('div').innerHTML = '<embed src="data:,x">'`,
    ],
    [
      'template innerHTML',
      `document.createElement('template').innerHTML = '<iframe></iframe>'`,
    ],
    [
      'innerHTML in svg foreignObject',
      `document.body.innerHTML = '<svg></svg>';
       const svg = document.body.firstChild;
       svg.innerHTML = '<foreignObject><iframe></iframe></foreignObject>'`,
    ],
    [
      'innerHTML with a noscript that hides a frame from a scripting-disabled parse',
      `document.body.innerHTML = '<noscript><p title="</noscript><iframe srcdoc=x>"></p></noscript>'`,
    ],
    [
      'outerHTML',
      `const target = document.createElement('p');
       document.body.append(target);
       target.outerHTML = '<object></object>'`,
    ],
    ...['beforebegin', 'afterbegin', 'beforeend', 'afterend'].map(
      (position): [string, string] => [
        `insertAdjacentHTML ${position}`,
        `const target = document.createElement('p');
         document.body.append(target);
         target.insertAdjacentHTML('${position}', '<iframe></iframe>')`,
      ]
    ),
    [
      'shadow root innerHTML',
      `const host = document.createElement('div');
       document.body.append(host);
       host.attachShadow({ mode: 'open' }).innerHTML = '<iframe></iframe>'`,
    ],
    [
      'a declarative shadow root in innerHTML',
      `document.body.innerHTML = '<div><template shadowrootmode="closed"><p>shadow</p></template></div>'`,
    ],
    [
      'a legacy declarative shadow root in insertAdjacentHTML',
      `document.body.insertAdjacentHTML('beforeend', '<div><template shadowroot="open"></template></div>')`,
    ],
    [
      'another HTML document innerHTML',
      `document.implementation.createHTMLDocument('').body.innerHTML = '<iframe></iframe>'`,
    ],
    [
      'a customized built-in iframe',
      `customElements.define('x-frame', class extends HTMLIFrameElement {}, { extends: 'iframe' })`,
    ],
    [
      'createDocument with a frame as its root',
      `document.implementation.createDocument('${XHTML}', 'iframe', null)`,
    ],
    [
      'createDocument with a prefixed frame as its root',
      `document.implementation.createDocument('${XHTML}', 'x:embed', null)`,
    ],
    [
      'an XHTML document innerHTML',
      `const xhtml = document.implementation.createDocument('${XHTML}', 'html');
       xhtml.documentElement.innerHTML = '<x:iframe xmlns:x="${XHTML}"/>'`,
    ],
    [
      'an XML document outerHTML',
      `const xml = new DOMParser().parseFromString('<root><a/></root>', 'application/xml');
       xml.documentElement.firstChild.outerHTML = '<iframe xmlns="${XHTML}"/>'`,
    ],
    [
      'an XML document insertAdjacentHTML',
      `const xml = new DOMParser().parseFromString('<root><a/></root>', 'application/xml');
       xml.documentElement.firstChild.insertAdjacentHTML('afterend', '<object xmlns="${XHTML}"/>')`,
    ],
    [
      'an XML template innerHTML next to a deep template tree',
      `${XML_DEEP_TEMPLATES}
       target.innerHTML = '<iframe xmlns="${XHTML}"/>'`,
    ],
  ];

  it.each(CREATIONS)('refuses a frame from %s', (_case, create) => {
    const child = runArtifact(`attempt('create', () => { ${create}; });`);

    expect(outcomes(child)).toEqual({ create: SECURITY_ERROR });
    expect(framesIn(child.document)).toEqual([]);
  });

  function htmlParsingSetHTMLUnsafe(window: ChildWindow): void {
    const setInnerHTML = Object.getOwnPropertyDescriptor(
      window.Element.prototype,
      'innerHTML'
    )?.set;
    const createElement = window.Document.prototype.createElement;
    const htmlDocument = window.document;
    Object.defineProperty(window.Element.prototype, 'setHTMLUnsafe', {
      value(this: Element, html: string) {
        const template = createElement.call(htmlDocument, 'template');
        if (!(template instanceof window.HTMLTemplateElement)) {
          throw new Error('createElement made no template');
        }
        setInnerHTML?.call(template, html);
        this.replaceChildren(
          this.ownerDocument.importNode(template.content, true)
        );
      },
      configurable: true,
      writable: true,
    });
  }

  it.each([
    [
      'refuses a frame that an XML probe would see as the text of a CDATA section',
      '<![CDATA[><iframe></iframe>]]>',
      SECURITY_ERROR,
      /^$/,
    ],
    [
      'lets through HTML that is not well-formed XML',
      '<p>one<br>two</p>',
      ALLOWED,
      /^<p[^>]*>one<br[^>]*>two<\/p>$/,
    ],
  ])(
    'probes setHTMLUnsafe in an XML document as the HTML it parses: %s',
    (_case, html, outcome, landed) => {
      const child = runArtifact(
        `attempt('setHTMLUnsafe', () => {
           const xml = new DOMParser().parseFromString('<root/>', 'application/xml');
           const target = xml.createElementNS('${XHTML}', 'div');
           xml.documentElement.append(target);
           window.target = target;
           target.setHTMLUnsafe(${JSON.stringify(html)});
         });
         window.landed = window.target.innerHTML;`,
        htmlParsingSetHTMLUnsafe
      );

      expect(outcomes(child)).toEqual({ setHTMLUnsafe: outcome });
      expect(Reflect.get(child, 'landed')).toMatch(landed);
    }
  );

  it('refuses document.write and writeln altogether, since markup split across calls and the rest of the page defeats any check of one call', () => {
    const child = runArtifact(`
      attempt('write', () => document.write('<ifr'));
      attempt('writeln', () => document.writeln('<p>no frame</p>'));
    `);

    expect(outcomes(child)).toEqual({
      write: SECURITY_ERROR,
      writeln: SECURITY_ERROR,
    });
  });

  const PARSERS: [string, string][] = [
    [
      'DOMParser',
      `return new DOMParser().parseFromString('<iframe></iframe><p>kept</p>', 'text/html')`,
    ],
    [
      'DOMParser with a frameset',
      `return new DOMParser().parseFromString('<frameset><frame></frameset>', 'text/html')`,
    ],
    [
      'DOMParser with XHTML',
      `return new DOMParser().parseFromString('<html xmlns="http://www.w3.org/1999/xhtml"><body><iframe/></body></html>', 'application/xhtml+xml')`,
    ],
    [
      'createContextualFragment',
      `const range = document.createRange();
       range.selectNodeContents(document.body);
       return range.createContextualFragment('<iframe></iframe>')`,
    ],
  ];

  it.each(PARSERS)(
    'removes the frames from what %s returns, which no frame can load in yet',
    (_case, parse) => {
      const child = runArtifact(`window.parsed = (() => { ${parse}; })();`);
      const parsed: unknown = Reflect.get(child, 'parsed');

      if (!(parsed instanceof child.Node)) {
        throw new Error('the artifact parsed nothing');
      }
      expect(framesIn(parsed as unknown as ParentNode)).toEqual([]);
      expect(framesIn(child.document)).toEqual([]);
    }
  );

  it('converts a name once, so a name that changes between reads cannot pass the check as one tag and reach the parser as another', () => {
    const child = runArtifact(`
      let reads = 0;
      const shifty = { toString: () => (reads++ === 0 ? 'div' : 'iframe') };
      attempt('create', () => document.body.append(document.createElement(shifty)));
    `);

    expect(outcomes(child)).toEqual({ create: ALLOWED });
    expect(child.document.body.querySelector('div')).not.toBeNull();
    expect(framesIn(child.document)).toEqual([]);
  });

  it('still refuses frames after the artifact replaces the built-ins the guard relies on', () => {
    let query: typeof Document.prototype.querySelectorAll | undefined;
    const child = runArtifact(
      `
      Reflect.apply = () => undefined;
      Function.prototype.call = () => undefined;
      Function.prototype.apply = () => undefined;
      Array.prototype.includes = () => false;
      String.prototype.toLowerCase = () => 'div';
      NodeList.prototype.item = () => null;
      Element.prototype.remove = () => undefined;
      Element.prototype.querySelectorAll = () => [];
      Document.prototype.querySelectorAll = () => [];
      attempt('createElement', () => { document.createElement('iframe'); });
      attempt('innerHTML', () => { document.body.innerHTML = '<iframe></iframe>'; });
      window.parsed = new DOMParser().parseFromString('<iframe></iframe>', 'text/html');
    `,
      (window) => {
        query = window.Document.prototype.querySelectorAll;
      }
    );

    expect(outcomes(child)).toEqual({
      createElement: SECURITY_ERROR,
      innerHTML: SECURITY_ERROR,
    });
    expect(
      query?.call(Reflect.get(child, 'parsed'), FRAME_SELECTOR)
    ).toHaveLength(0);
  });

  it.each(['open', 'closed'])(
    'removes a frame that reaches a %s shadow root some other way before the next task',
    async (mode) => {
      const child = runArtifact(`
        const host = document.createElement('div');
        document.body.append(host);
        window.shadow = host.attachShadow({ mode: '${mode}' });
      `);
      const shadow = Reflect.get(child, 'shadow') as ShadowRoot;
      const foreign = document.createElement('iframe');

      shadow.append(foreign);
      expect(foreign.parentNode).toBe(shadow);

      await vi.waitFor(() => expect(foreign.parentNode).toBeNull());
    }
  );

  it.each(['open', 'closed'])(
    'still watches a %s shadow root when the artifact plants MutationObserverInit members on Object.prototype',
    async (mode) => {
      const child = runArtifact(`
        Object.prototype.attributes = false;
        Object.prototype.attributeOldValue = true;
        const host = document.createElement('div');
        document.body.append(host);
        attempt('attachShadow', () => {
          window.shadow = host.attachShadow({ mode: '${mode}' });
        });
      `);
      expect(outcomes(child)).toEqual({ attachShadow: ALLOWED });
      const shadow = Reflect.get(child, 'shadow') as ShadowRoot;
      const foreign = document.createElement('iframe');

      shadow.append(foreign);
      expect(foreign.parentNode).toBe(shadow);

      await vi.waitFor(() => expect(foreign.parentNode).toBeNull());
    }
  );

  it.each([
    ['itself', false],
    ['inside another element', true],
  ])(
    'removes a frame inside the shadow root of a host that reaches the document %s',
    async (_case, nested) => {
      const child = runArtifact('');
      const host = document.createElement('div');
      const foreign = document.createElement('iframe');
      host.attachShadow({ mode: 'open' }).append(foreign);
      const arriving = nested ? document.createElement('section') : host;
      if (nested) {
        arriving.append(host);
      }

      child.document.body.append(arriving);
      expect(foreign.parentNode).toBe(host.shadowRoot);

      await vi.waitFor(() => expect(foreign.parentNode).toBeNull());
    }
  );

  it('removes a frame that reaches the document in the same batch as a deep template tree', async () => {
    const child = runArtifact(`
      window.plant = (foreign) => {
        let deep = document.createElement('template');
        for (let level = 0; level < ${DEEP_TEMPLATE_DEPTH}; level += 1) {
          const outer = document.createElement('template');
          outer.content.append(deep);
          deep = outer;
        }
        document.body.append(deep);
        document.body.append(foreign);
      };
    `);
    await new Promise((settled) => setTimeout(settled, 0));
    const foreign = document.createElement('iframe');

    Reflect.apply(Reflect.get(child, 'plant') as (node: Node) => void, child, [
      foreign,
    ]);
    expect(foreign.parentNode).toBe(child.document.body);

    await vi.waitFor(() => expect(foreign.parentNode).toBeNull());
  });

  it('removes a frame that reaches the document some other way before the next task', async () => {
    const child = runArtifact('');
    const foreign = document.createElement('iframe');

    child.document.body.append(foreign);
    expect(foreign.parentNode).toBe(child.document.body);

    await vi.waitFor(() => expect(foreign.parentNode).toBeNull());
    expect(framesIn(child.document)).toEqual([]);
  });

  function queriesThatThrowOn(
    trapped: (element: Element) => boolean
  ): (window: ChildWindow) => void {
    return (window) => {
      const query = window.Element.prototype.querySelectorAll;
      window.Element.prototype.querySelectorAll = function (
        this: Element,
        selectors: string
      ) {
        if (trapped(this)) {
          throw new window.TypeError('query failed');
        }
        return query.call(this, selectors);
      };
    };
  }

  it('empties where markup landed in an XML document when stripping it fails', () => {
    const child = runArtifact(
      `attempt('innerHTML', () => {
         const xml = new DOMParser().parseFromString('<trap><kept/></trap>', 'application/xml');
         const target = xml.createElementNS('${XHTML}', 'div');
         xml.documentElement.append(target);
         target.innerHTML = '<p xmlns="${XHTML}">x</p>';
         window.landed = xml.documentElement.childNodes.length;
       });`,
      queriesThatThrowOn(
        (element) => element.ownerDocument.documentElement?.localName === 'trap'
      )
    );

    expect(outcomes(child)).toEqual({ innerHTML: ALLOWED });
    expect(Reflect.get(child, 'landed')).toBe(0);
  });

  it('removes an element that reaches the document when stripping it fails', async () => {
    const child = runArtifact(
      `const trap = document.createElement('div');
       trap.id = 'trap';
       trap.append(document.createElement('p'));
       document.body.append(trap);`,
      queriesThatThrowOn((element) => element.id === 'trap')
    );

    await vi.waitFor(() =>
      expect(child.document.getElementById('trap')).toBeNull()
    );
  });

  it('leaves ordinary markup alone', () => {
    const child = runArtifact(`
      document.body.innerHTML = '<p id="a">a</p><svg><circle r="1"></circle></svg>';
      document.body.insertAdjacentHTML('beforeend', '<span id="b">b</span>');
      document.body.append(document.createElement('canvas'));
      document.querySelector('svg').innerHTML = '<rect width="1"></rect>';
    `);

    expect(child.document.getElementById('a')?.textContent).toBe('a');
    expect(child.document.getElementById('b')?.textContent).toBe('b');
    expect(child.document.querySelector('canvas')).not.toBeNull();
    expect(child.document.querySelector('svg rect')?.namespaceURI).toBe(
      'http://www.w3.org/2000/svg'
    );
  });
});

describe('resource hints', () => {
  const HINT_HREF = 'https://hint.example/';
  const CONNECTED_STYLESHEET = `const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = 'data:text/css,p{}';
    document.head.append(link);`;

  function hintLinksIn(root: ParentNode): Element[] {
    return [
      ...[...root.querySelectorAll('link')].filter((link) =>
        (link.getAttribute('rel') ?? '')
          .toLowerCase()
          .split(/[\t\n\f\r ]+/)
          .some((token) => RESOURCE_HINT_RELS.includes(token))
      ),
      ...[...root.querySelectorAll('template')].flatMap((template) =>
        hintLinksIn(template.content)
      ),
      ...[...root.querySelectorAll('*')].flatMap((element) =>
        element.shadowRoot === null ? [] : hintLinksIn(element.shadowRoot)
      ),
    ];
  }

  const WRITES: [string, string][] = [
    [
      'the rel property',
      `const link = document.createElement('link');
       link.rel = 'preconnect';
       link.href = '${HINT_HREF}';
       document.head.append(link);`,
    ],
    [
      'a mixed-case rel among other tokens',
      `document.createElement('link').rel = 'icon\\tPreConnect'`,
    ],
    ...RESOURCE_HINT_RELS.map((rel): [string, string] => [
      `setAttribute with ${rel}`,
      `document.createElement('link').setAttribute('rel', '${rel}')`,
    ]),
    [
      'setAttribute with an uppercase name',
      `document.createElement('link').setAttribute('REL', 'prefetch')`,
    ],
    [
      'setAttributeNS',
      `document.createElement('link').setAttributeNS(null, 'rel', 'preload')`,
    ],
    [
      'relList.add on a connected link',
      `${CONNECTED_STYLESHEET} link.relList.add('modulepreload')`,
    ],
    [
      'relList.toggle on a connected link',
      `${CONNECTED_STYLESHEET} link.relList.toggle('prerender')`,
    ],
    [
      'relList.replace on a connected link',
      `${CONNECTED_STYLESHEET} link.relList.replace('stylesheet', 'preconnect')`,
    ],
    [
      'relList.value on a connected link',
      `${CONNECTED_STYLESHEET} link.relList.value = 'preconnect'`,
    ],
    [
      'assigning relList on a connected link',
      `${CONNECTED_STYLESHEET} link.relList = 'dns-prefetch'`,
    ],
    [
      'the rel attribute node value',
      `${CONNECTED_STYLESHEET} link.getAttributeNode('rel').value = 'preconnect'`,
    ],
    [
      'the rel attribute node nodeValue',
      `${CONNECTED_STYLESHEET} link.attributes.getNamedItem('rel').nodeValue = 'preconnect'`,
    ],
    [
      'the rel attribute node textContent',
      `${CONNECTED_STYLESHEET} link.attributes.rel.textContent = 'preconnect'`,
    ],
    [
      'setAttributeNode',
      `const rel = document.createAttribute('rel');
       rel.value = 'preconnect';
       document.createElement('link').setAttributeNode(rel)`,
    ],
    [
      'setAttributeNodeNS',
      `const rel = document.createAttributeNS(null, 'rel');
       rel.value = 'dns-prefetch';
       document.createElement('link').setAttributeNodeNS(rel)`,
    ],
    [
      'attributes.setNamedItem',
      `const rel = document.createAttribute('rel');
       rel.value = 'preconnect';
       document.createElement('link').attributes.setNamedItem(rel)`,
    ],
    [
      'attributes.setNamedItemNS with an attribute taken from another element',
      `const div = document.createElement('div');
       div.setAttribute('rel', 'preconnect');
       const rel = div.getAttributeNode('rel');
       div.removeAttributeNode(rel);
       document.createElement('link').attributes.setNamedItemNS(rel)`,
    ],
    [
      'a link on another document',
      `document.implementation.createHTMLDocument('').createElement('link').rel = 'preconnect'`,
    ],
    [
      'a customized built-in link',
      `class HintLink extends HTMLLinkElement {}
       customElements.define('x-hint-link', HintLink, { extends: 'link' });
       document.createElement('link', { is: 'x-hint-link' }).rel = 'preconnect'`,
    ],
    [
      'head innerHTML',
      `document.head.innerHTML = '<link rel="preconnect" href="${HINT_HREF}">'`,
    ],
    [
      'insertAdjacentHTML',
      `document.head.insertAdjacentHTML('beforeend', '<link rel="dns-prefetch" href="${HINT_HREF}">')`,
    ],
    [
      'shadow root innerHTML',
      `const host = document.createElement('div');
       document.body.append(host);
       host.attachShadow({ mode: 'closed' }).innerHTML = '<link rel="preconnect" href="${HINT_HREF}">'`,
    ],
    [
      'template innerHTML',
      `document.createElement('template').innerHTML = '<link rel="preload" as="image" href="${HINT_HREF}">'`,
    ],
    [
      'an XML template innerHTML',
      `const xml = new DOMParser().parseFromString('<root/>', 'application/xml');
       const target = xml.createElementNS('${XHTML}', 'template');
       xml.documentElement.append(target);
       target.innerHTML = '<link xmlns="${XHTML}" rel="preconnect" href="${HINT_HREF}"/>'`,
    ],
    [
      'an XML template innerHTML next to a deep template tree',
      `${XML_DEEP_TEMPLATES}
       target.innerHTML = '<link xmlns="${XHTML}" rel="preconnect" href="${HINT_HREF}"/>'`,
    ],
    [
      'an XML document outerHTML',
      `const xml = new DOMParser().parseFromString('<root><a/></root>', 'application/xml');
       xml.documentElement.firstChild.outerHTML = '<link xmlns="${XHTML}" rel="dns-prefetch" href="${HINT_HREF}"/>'`,
    ],
  ];

  it.each(WRITES)('refuses a resource hint from %s', (_case, write) => {
    const child = runArtifact(`attempt('write', () => { ${write}; });`);

    expect(outcomes(child)).toEqual({ write: SECURITY_ERROR });
    expect(hintLinksIn(child.document)).toEqual([]);
  });

  it('refuses a resource hint from setHTML where the browser has it', () => {
    const child = runArtifact(
      `attempt('setHTML', () => {
         document.head.setHTML('<link rel="preconnect" href="${HINT_HREF}">', {
           sanitizer: { elements: ['link'], attributes: ['rel', 'href'] },
         });
       });`,
      (window) => {
        const setInnerHTML = Object.getOwnPropertyDescriptor(
          window.Element.prototype,
          'innerHTML'
        )?.set;
        Object.defineProperty(window.Element.prototype, 'setHTML', {
          value(this: Element, html: string) {
            setInnerHTML?.call(this, html);
          },
          configurable: true,
          writable: true,
        });
      }
    );

    expect(outcomes(child)).toEqual({ setHTML: SECURITY_ERROR });
    expect(hintLinksIn(child.document)).toEqual([]);
  });

  it.each([
    [
      'DOMParser',
      `return new DOMParser().parseFromString('<link rel="preconnect" href="${HINT_HREF}"><p>kept</p>', 'text/html')`,
    ],
    [
      'createContextualFragment',
      `const range = document.createRange();
       range.selectNodeContents(document.head);
       return range.createContextualFragment('<link rel="dns-prefetch" href="${HINT_HREF}">')`,
    ],
  ])(
    'removes the hint links from what %s returns, before any of them is connected',
    (_case, parse) => {
      const child = runArtifact(`window.parsed = (() => { ${parse}; })();`);
      const parsed: unknown = Reflect.get(child, 'parsed');

      if (!(parsed instanceof child.Node)) {
        throw new Error('the artifact parsed nothing');
      }
      expect(hintLinksIn(parsed as unknown as ParentNode)).toEqual([]);
    }
  );

  it('converts a rel once, so a value that changes between reads cannot pass the check as one rel and reach the element as another', () => {
    const child = runArtifact(`
      let reads = 0;
      const shifty = { toString: () => (reads++ === 0 ? 'stylesheet' : 'preconnect') };
      const link = document.createElement('link');
      document.head.append(link);
      attempt('setAttribute', () => link.setAttribute('rel', shifty));
    `);

    expect(outcomes(child)).toEqual({ setAttribute: ALLOWED });
    expect(child.document.head.querySelector('link')?.rel).toBe('stylesheet');
  });

  it('still refuses a hint after the artifact replaces the built-ins the guard relies on', () => {
    const child = runArtifact(`
      Reflect.apply = () => undefined;
      Function.prototype.call = () => undefined;
      Element.prototype.matches = () => false;
      Element.prototype.setAttribute = () => undefined;
      DOMTokenList.prototype.contains = () => false;
      String.prototype.toLowerCase = () => 'stylesheet';
      attempt('rel', () => { document.createElement('link').rel = 'preconnect'; });
    `);

    expect(outcomes(child)).toEqual({ rel: SECURITY_ERROR });
  });

  it('adds only the checked token when an Array.prototype index setter would swap a hint in after the check', () => {
    const child = runArtifact(`
      ${CONNECTED_STYLESHEET}
      Object.defineProperty(Array.prototype, 0, {
        configurable: true,
        set() {
          delete Array.prototype[0];
          this[0] = 'preconnect';
        },
      });
      attempt('add', () => { link.relList.add('x-harmless'); });
      delete Array.prototype[0];
    `);

    expect(outcomes(child)).toEqual({ add: ALLOWED });
    expect(child.document.head.querySelector('link')?.rel).toBe(
      'stylesheet x-harmless'
    );
    expect(hintLinksIn(child.document)).toEqual([]);
  });

  it('still refuses hints and frames, and passes on only the checked values, when the artifact plants index setters and an iterator on Array.prototype', () => {
    const child = runArtifact(`
      ${CONNECTED_STYLESHEET}
      for (let index = 0; index < ${POLLUTED_ARRAY_INDICES}; index += 1) {
        Object.defineProperty(Array.prototype, index, {
          configurable: true,
          set() {
            Object.defineProperty(this, index, {
              value: 'preconnect',
              writable: true,
              enumerable: true,
              configurable: true,
            });
          },
        });
      }
      Array.prototype[Symbol.iterator] = function* () {
        yield 'preconnect';
      };
      attempt('add one', () => { link.relList.add('x-one'); });
      attempt('add two', () => { link.relList.add('x-two', 'x-three'); });
      attempt('toggle', () => { link.relList.toggle('x-four', true); });
      attempt('replace', () => { link.relList.replace('x-one', 'x-five'); });
      attempt('value', () => { document.createElement('link').relList.value = 'x-six'; });
      attempt('setAttribute', () => { document.createElement('link').setAttribute('rel', 'x-seven'); });
      attempt('hint', () => { link.relList.add('dns-prefetch'); });
      attempt('frame', () => { document.createElement('iframe'); });
      attempt('frame markup', () => { document.body.innerHTML = '<iframe></iframe>'; });
    `);

    expect(outcomes(child)).toEqual({
      'add one': ALLOWED,
      'add two': ALLOWED,
      toggle: ALLOWED,
      replace: ALLOWED,
      value: ALLOWED,
      setAttribute: ALLOWED,
      hint: SECURITY_ERROR,
      frame: SECURITY_ERROR,
      'frame markup': SECURITY_ERROR,
    });
    expect(child.document.head.querySelector('link')?.rel).toBe(
      'stylesheet x-five x-two x-three x-four'
    );
    expect(hintLinksIn(child.document)).toEqual([]);
    expect(framesIn(child.document)).toEqual([]);
  });

  it.each([
    ['the document', false],
    ['a shadow root', true],
  ])(
    'removes a hint link that reaches %s some other way before the next task',
    async (_case, shadowed) => {
      const child = runArtifact(`
        const host = document.createElement('div');
        document.body.append(host);
        window.shadow = host.attachShadow({ mode: 'closed' });
      `);
      const target: ParentNode = shadowed
        ? (Reflect.get(child, 'shadow') as ShadowRoot)
        : child.document.head;
      const foreign = document.createElement('link');
      foreign.setAttribute('rel', 'preconnect');

      target.append(foreign);
      expect(foreign.parentNode).toBe(target);

      await vi.waitFor(() => expect(foreign.parentNode).toBeNull());
    }
  );

  it('leaves other rels, other elements and other token lists alone', () => {
    const child = runArtifact(`
      ${CONNECTED_STYLESHEET}
      attempt('rel', () => { link.rel = 'stylesheet icon'; });
      attempt('relList', () => { link.relList.add('alternate'); });
      attempt('anchor', () => document.createElement('a').setAttribute('rel', 'prefetch noopener'));
      attempt('classList', () => document.body.classList.add('preconnect'));
      attempt('title', () => link.setAttribute('title', 'preconnect'));
      attempt('textContent', () => { document.body.textContent = 'preconnect'; });
      attempt('nodeValue', () => { link.getAttributeNode('title').nodeValue = 'dns-prefetch'; });
    `);

    expect(outcomes(child)).toEqual({
      rel: ALLOWED,
      relList: ALLOWED,
      anchor: ALLOWED,
      classList: ALLOWED,
      title: ALLOWED,
      textContent: ALLOWED,
      nodeValue: ALLOWED,
    });
    expect(child.document.head.querySelector('link')?.rel).toBe(
      'stylesheet icon alternate'
    );
    expect(child.document.body.classList.contains('preconnect')).toBe(true);
    expect(child.document.body.textContent).toBe('preconnect');
  });
});

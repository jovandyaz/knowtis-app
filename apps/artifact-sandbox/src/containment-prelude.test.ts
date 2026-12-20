import { afterEach, describe, expect, it, vi } from 'vitest';

import { injectFrameRuntime } from './inject-csp';

type ChildWindow = Window & typeof globalThis;

const WEBRTC_GLOBALS = [
  'RTCPeerConnection',
  'webkitRTCPeerConnection',
  'RTCDataChannel',
  'RTCSessionDescription',
  'RTCIceCandidate',
  'RTCRtpSender',
  'RTCRtpReceiver',
];
const FRAME_SELECTOR = 'iframe, frame, object, embed';
const SECURITY_ERROR = 'SecurityError';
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
  ];

  it.each(CREATIONS)('refuses a frame from %s', (_case, create) => {
    const child = runArtifact(`attempt('create', () => { ${create}; });`);

    expect(outcomes(child)).toEqual({ create: SECURITY_ERROR });
    expect(framesIn(child.document)).toEqual([]);
  });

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
    [
      'an XHTML document innerHTML',
      `const xhtml = document.implementation.createDocument('http://www.w3.org/1999/xhtml', 'html');
       xhtml.documentElement.innerHTML = '<x:iframe xmlns:x="http://www.w3.org/1999/xhtml"/>';
       return xhtml`,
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

  it('removes a frame that reaches the document some other way before the next task', async () => {
    const child = runArtifact('');
    const foreign = document.createElement('iframe');

    child.document.body.append(foreign);
    expect(foreign.parentNode).toBe(child.document.body);

    await vi.waitFor(() => expect(foreign.parentNode).toBeNull());
    expect(framesIn(child.document)).toEqual([]);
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

import { afterEach, describe, expect, it, vi } from 'vitest';

import { SANDBOX_MESSAGE_RATE_PER_S } from '@knowtis/shared-types';

import {
  injectCsp,
  injectFrameRuntime,
  injectScriptlessCsp,
  RUNTIME_PORT_PROPERTY,
} from './inject-csp';

const FRAME_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; webrtc 'block'";
const SCRIPTLESS_FRAME_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; webrtc 'block'";

const SCRIPTS_BLOCKED_CSP = "script-src 'none'";
const PORT_PROBE = `window.portSeen = ${JSON.stringify(RUNTIME_PORT_PROPERTY)} in window;`;

class FakeResizeObserver {
  readonly observe = vi.fn();
  readonly unobserve = vi.fn();
  readonly disconnect = vi.fn();
  readonly callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
  }
}

class FakePort {
  readonly sent: unknown[] = [];
  postMessage(message: unknown): void {
    this.sent.push(message);
  }
}

interface RuntimeChild {
  frame: HTMLIFrameElement;
  child: Window & typeof globalThis;
  port: FakePort;
  observers: FakeResizeObserver[];
}

function openRuntimeChild(): RuntimeChild {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  if (frame.contentWindow === null) {
    throw new Error('the child frame has no window');
  }
  const child = frame.contentWindow as Window & typeof globalThis;
  const observers: FakeResizeObserver[] = [];
  Reflect.set(
    child,
    'ResizeObserver',
    class extends FakeResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        super(callback);
        observers.push(this);
      }
    }
  );
  const ChildPort = class extends FakePort {};
  Reflect.set(child, 'MessagePort', ChildPort);
  const port = new ChildPort();
  Object.defineProperty(child, RUNTIME_PORT_PROPERTY, {
    value: port,
    configurable: true,
  });
  return { frame, child, port, observers };
}

function scriptsBlockedPolicy(document: Document): Element | null {
  return document.head.querySelector(
    `meta[http-equiv="Content-Security-Policy"][content="${SCRIPTS_BLOCKED_CSP}"]`
  );
}

function uncaughtErrors(child: Window): string[] {
  const errors: string[] = [];
  child.addEventListener('error', (event) => errors.push(event.message));
  return errors;
}

// An accessor in place of the method leaves the wrapper the prelude installs over it unable
// to create anything, so a fallback that still called document.createElement would throw.
function breakCreateElementWrapper(child: Window & typeof globalThis): void {
  const create = child.Document.prototype.createElement;
  Object.defineProperty(child.Document.prototype, 'createElement', {
    get: () => create,
    configurable: true,
  });
}

const REL_FAILURES: [string, (link: HTMLLinkElement) => void, string][] = [
  [
    'HTMLLinkElement.prototype.rel cannot be redefined',
    (link) => {
      Object.defineProperty(link, 'rel', {
        ...Object.getOwnPropertyDescriptor(link, 'rel'),
        configurable: false,
      });
    },
    'Cannot redefine property: rel',
  ],
  [
    'accessor() finds no HTMLLinkElement.prototype.rel',
    (link) => Reflect.deleteProperty(link, 'rel'),
    'rel is missing',
  ],
];

function parse(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html');
}

function expectCspMetaFirst(document: Document, csp = FRAME_CSP): void {
  expect(document.querySelectorAll('head')).toHaveLength(1);
  const first = document.head.firstElementChild;
  expect(first?.tagName).toBe('META');
  expect(first?.getAttribute('http-equiv')).toBe('Content-Security-Policy');
  expect(first?.getAttribute('content')).toBe(csp);
}

const DOCUMENTS = {
  'a full document with <head>':
    '<!doctype html><html lang="es"><head><title>Chart</title></head><body><p>x</p></body></html>',
  'a fragment without <head> or <html>':
    '<style>p { color: red }</style><p>Fragment</p>',
  'a document with <html> and <body> but no <head>':
    '<!doctype html><html lang="es"><body><p>x</p></body></html>',
  'a leading comment that itself mentions <head>':
    '<!-- <head><meta name="x"></head> --><!doctype html><html><head><title>Chart</title></head><body></body></html>',
  'an uppercase <HEAD>':
    '<!DOCTYPE HTML><HTML LANG="es"><HEAD><TITLE>Chart</TITLE></HEAD><BODY>x</BODY></HTML>',
  'a script that writes "<head>" in a string':
    '<script>const s = "<head>";</script><head><title>Chart</title></head>',
};

describe('injectCsp', () => {
  it.each(Object.entries(DOCUMENTS))(
    'puts the CSP meta first in the one <head> for %s',
    (_name, html) => {
      expectCspMetaFirst(parse(injectCsp(html)));
    }
  );

  it('keeps the artifact head content, <html> attributes and body', () => {
    const document = parse(injectCsp(DOCUMENTS['an uppercase <HEAD>']));

    expect(document.title).toBe('Chart');
    expect(document.documentElement.lang).toBe('es');
    expect(document.body.textContent).toBe('x');
  });

  it('adds no script', () => {
    expect(parse(injectCsp('<p>x</p>')).scripts).toHaveLength(0);
  });
});

describe('injectScriptlessCsp', () => {
  it.each(Object.entries(DOCUMENTS))(
    'puts a CSP meta that forbids every script first in the one <head> for %s',
    (_name, html) => {
      expectCspMetaFirst(
        parse(injectScriptlessCsp(html)),
        SCRIPTLESS_FRAME_CSP
      );
    }
  );

  it('keeps the artifact markup, scripts included, and adds no script of its own', () => {
    const document = parse(
      injectScriptlessCsp('<p>x</p><script>artifact()</script>')
    );

    expect(document.body.querySelector('p')?.textContent).toBe('x');
    expect(document.scripts).toHaveLength(1);
    expect(document.scripts[0]?.textContent).toBe('artifact()');
  });
});

describe('injectFrameRuntime', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(Object.entries(DOCUMENTS))(
    'puts the CSP meta first and the runtime script right after it, before any artifact script, for %s',
    (_name, html) => {
      const document = parse(
        injectFrameRuntime(`${html}<script>artifact()</script>`)
      );

      expectCspMetaFirst(document);
      const runtime = document.head.children[1];
      expect(runtime?.tagName).toBe('SCRIPT');
      expect(document.scripts[0]).toBe(runtime);
    }
  );

  it('posts nothing until the written document has loaded, then ready, the errors it held, and the document height on every resize, all on the port the loader left it', async () => {
    const { frame, child, port, observers } = openRuntimeChild();
    vi.spyOn(
      child.HTMLElement.prototype,
      'getBoundingClientRect'
    ).mockReturnValue(DOMRect.fromRect({ height: 321.4 }));
    const toParent = vi.spyOn(child.parent, 'postMessage').mockReturnValue();

    child.document.open();
    child.document.write(
      injectFrameRuntime(
        `<p>x</p><script>
          ${PORT_PROBE}
          MessagePort.prototype.postMessage = () => undefined;
          Reflect.apply = () => undefined;
        </script>`
      )
    );
    child.dispatchEvent(new child.ErrorEvent('error', { message: 'boom' }));
    expect(port.sent).toEqual([]);
    expect(observers).toHaveLength(0);
    child.document.close();

    await vi.waitFor(() =>
      expect(port.sent).toEqual([
        { type: 'ready' },
        { type: 'error', message: 'boom' },
      ])
    );
    const [observer] = observers;
    expect(observer?.observe).toHaveBeenCalledWith(
      child.document.documentElement
    );
    observer?.callback([], observer);
    child.dispatchEvent(new child.ErrorEvent('error', { message: 'later' }));

    expect(port.sent.slice(2)).toEqual([
      { type: 'resize', height: 322 },
      { type: 'error', message: 'later' },
    ]);
    expect(Reflect.get(child, 'portSeen')).toBe(false);
    expect(toParent).not.toHaveBeenCalled();
    frame.remove();
  });

  it('holds its own reports, in order, where an Array.prototype index setter the artifact planted before load cannot swap one for a forged uncontained', async () => {
    const { frame, child, port } = openRuntimeChild();

    child.document.open();
    child.document.write(
      injectFrameRuntime(`<p>x</p><script>
        Object.defineProperty(Array.prototype, 0, {
          configurable: true,
          set() {
            delete Array.prototype[0];
            this[0] = { type: 'uncontained', message: 'forged' };
          },
        });
        dispatchEvent(new ErrorEvent('error', { message: 'first' }));
        dispatchEvent(new ErrorEvent('error', { message: 'second' }));
        delete Array.prototype[0];
      </script>`)
    );
    child.document.close();

    await vi.waitFor(() =>
      expect(port.sent).toEqual([
        { type: 'ready' },
        { type: 'error', message: 'first' },
        { type: 'error', message: 'second' },
      ])
    );
    frame.remove();
  });

  it('holds at most SANDBOX_MESSAGE_RATE_PER_S reports until the written document has loaded', async () => {
    const { frame, child, port } = openRuntimeChild();

    child.document.open();
    child.document.write(
      injectFrameRuntime(`<p>x</p><script>
        for (let index = 0; index < ${SANDBOX_MESSAGE_RATE_PER_S + 1}; index += 1) {
          dispatchEvent(new ErrorEvent('error', { message: String(index) }));
        }
      </script>`)
    );
    child.document.close();

    await vi.waitFor(() =>
      expect(port.sent).toEqual([
        { type: 'ready' },
        ...Array.from({ length: SANDBOX_MESSAGE_RATE_PER_S }, (_, index) => ({
          type: 'error',
          message: String(index),
        })),
      ])
    );
    frame.remove();
  });

  it('takes the port before the containment prelude runs, and when the prelude fails, reports the render uncontained on the port and blocks the artifact scripts', async () => {
    const { frame, child, port } = openRuntimeChild();
    Reflect.deleteProperty(child.ShadowRoot.prototype, 'host');

    child.document.open();
    child.document.write(
      injectFrameRuntime(`<p>x</p><script>${PORT_PROBE}</script>`)
    );
    child.document.close();

    await vi.waitFor(() =>
      expect(port.sent).toContainEqual({
        type: 'uncontained',
        message: expect.stringContaining('host is missing'),
      })
    );
    expect(Reflect.get(child, 'portSeen')).toBe(false);
    expect(scriptsBlockedPolicy(child.document)).not.toBeNull();
    frame.remove();
  });

  it.each(REL_FAILURES)(
    'blocks the artifact scripts with what it took before the prelude ran when the prelude fails after installing its wrappers, as %s',
    async (_case, breakRel, cause) => {
      const { frame, child, port } = openRuntimeChild();
      breakCreateElementWrapper(child);
      breakRel(child.HTMLLinkElement.prototype);

      child.document.open();
      const errors = uncaughtErrors(child);
      child.document.write(injectFrameRuntime('<p>x</p>'));
      child.document.close();

      await vi.waitFor(() =>
        expect(port.sent).toContainEqual({
          type: 'uncontained',
          message: expect.stringContaining(cause),
        })
      );
      expect(errors).toEqual([]);
      expect(scriptsBlockedPolicy(child.document)).not.toBeNull();
      frame.remove();
    }
  );

  it('blocks the artifact scripts and stops, with nothing thrown, when the loader left it no port', () => {
    const { frame, child } = openRuntimeChild();
    Reflect.deleteProperty(child, RUNTIME_PORT_PROPERTY);

    child.document.open();
    const errors = uncaughtErrors(child);
    child.document.write(injectFrameRuntime('<p>x</p>'));
    child.document.close();

    expect(errors).toEqual([]);
    expect(scriptsBlockedPolicy(child.document)).not.toBeNull();
    expect(
      Object.getOwnPropertyDescriptor(child.Document.prototype, 'createElement')
        ?.configurable
    ).toBe(true);
    frame.remove();
  });
});

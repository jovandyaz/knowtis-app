import { afterEach, describe, expect, it, vi } from 'vitest';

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
    const frame = document.createElement('iframe');
    document.body.append(frame);
    if (frame.contentWindow === null) {
      throw new Error('the child frame has no window');
    }
    const child = frame.contentWindow as Window & typeof globalThis;
    const observers: FakeResizeObserver[] = [];
    class FakeResizeObserver {
      readonly observe = vi.fn();
      readonly unobserve = vi.fn();
      readonly disconnect = vi.fn();
      readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
        observers.push(this);
      }
    }
    class FakePort {
      readonly sent: unknown[] = [];
      postMessage(message: unknown): void {
        this.sent.push(message);
      }
    }
    Reflect.set(child, 'ResizeObserver', FakeResizeObserver);
    Reflect.set(child, 'MessagePort', FakePort);
    vi.spyOn(
      child.HTMLElement.prototype,
      'getBoundingClientRect'
    ).mockReturnValue(DOMRect.fromRect({ height: 321.4 }));
    const toParent = vi.spyOn(child.parent, 'postMessage').mockReturnValue();
    const port = new FakePort();
    Object.defineProperty(child, RUNTIME_PORT_PROPERTY, {
      value: port,
      configurable: true,
    });

    child.document.open();
    child.document.write(
      injectFrameRuntime(
        `<p>x</p><script>
          window.portSeen = ${JSON.stringify(RUNTIME_PORT_PROPERTY)} in window;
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
});

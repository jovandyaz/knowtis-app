import {
  MessageChannel,
  receiveMessageOnPort,
  type MessagePort as NodeMessagePort,
} from 'node:worker_threads';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  SandboxConnectMessage,
  SandboxHostMessage,
} from '@knowtis/shared-types';

import { childDocumentMessage } from './bridge-protocol';
import { injectFrameRuntime, injectScriptlessCsp } from './inject-csp';
import { startShim, type Shim } from './shim';

const PARENT_ORIGIN = 'https://app.example';
const CONNECT: SandboxConnectMessage = {
  type: 'knowtis-sandbox:connect',
  version: 1,
};
const HTML = '<p>Artifact</p>';
const CHILD_DOCUMENT_PATH = '/v1/child.html';

let shim: Shim | undefined;
let clock = 0;
const openPorts: NodeMessagePort[] = [];

// jsdom has no MessageChannel, so Node's ports stand in for the transferred
// one; the shim only calls postMessage and onmessage on it.
function asDomPort(port: NodeMessagePort): MessagePort {
  return port as unknown as MessagePort;
}

interface ConnectOptions {
  origin?: string;
  source?: MessageEventSource | null;
  data?: unknown;
  withPort?: boolean;
}

function connect({
  origin = PARENT_ORIGIN,
  source = window.parent,
  data = CONNECT,
  withPort = true,
}: ConnectOptions = {}): NodeMessagePort {
  const { port1, port2 } = new MessageChannel();
  openPorts.push(port1, port2);
  window.dispatchEvent(
    new MessageEvent('message', {
      origin,
      source,
      data,
      ports: withPort ? [asDomPort(port2)] : [],
    })
  );
  return port1;
}

function received(port: NodeMessagePort): unknown[] {
  const messages: unknown[] = [];
  for (
    let next = receiveMessageOnPort(port);
    next !== undefined;
    next = receiveMessageOnPort(port)
  ) {
    messages.push(next.message);
  }
  return messages;
}

function connected(): NodeMessagePort {
  const port = connect();
  expect(received(port)).toEqual([{ type: 'ready' }]);
  return port;
}

function childFrame(): HTMLIFrameElement | null {
  return document.querySelector('iframe');
}

function send(port: NodeMessagePort, message: SandboxHostMessage): void {
  port.postMessage(message);
}

async function render(
  port: NodeMessagePort,
  html = HTML,
  scriptsEnabled = true
): Promise<HTMLIFrameElement> {
  const previous = childFrame();
  send(port, { type: 'render', html, scriptsEnabled });
  return vi.waitFor(() => {
    const frame = childFrame();
    if (frame === null || frame === previous) {
      throw new Error('the render has not replaced the child yet');
    }
    return frame;
  });
}

function childWindow(frame: HTMLIFrameElement): Window {
  const child = frame.contentWindow;
  if (child === null) {
    throw new Error('the child frame has no window');
  }
  return child;
}

function load(frame: HTMLIFrameElement): void {
  frame.dispatchEvent(new Event('load'));
}

function fromChild(
  data: unknown,
  source: MessageEventSource | null = childFrame()?.contentWindow ?? null
): void {
  window.dispatchEvent(
    new MessageEvent('message', { origin: 'null', source, data })
  );
}

beforeEach(() => {
  clock = 0;
  shim = startShim({
    window,
    parentOrigins: [PARENT_ORIGIN],
    now: () => clock,
  });
});

afterEach(() => {
  shim?.dispose();
  for (const port of openPorts.splice(0)) {
    port.close();
  }
  document.body.replaceChildren();
});

describe('connect handshake', () => {
  it('answers ready over the transferred port to a connect from an allowed parent origin', () => {
    connected();
  });

  it.each<[string, ConnectOptions]>([
    ['another origin', { origin: 'https://evil.example' }],
    ['a window other than its parent', { source: null }],
    ['another protocol version', { data: { ...CONNECT, version: 2 } }],
    ['another message type', { data: { type: 'render', version: 1 } }],
  ])(
    'ignores a connect from %s, then still accepts a valid one',
    (_case, options) => {
      expect(received(connect(options))).toEqual([]);
      connected();
    }
  );

  it('ignores a connect that transfers no port, then still accepts a valid one', () => {
    connect({ withPort: false });
    connected();
  });

  it('keeps the first port and ignores every later connect', async () => {
    const first = connected();

    expect(received(connect())).toEqual([]);
    await render(first);
  });
});

describe('render and stop', () => {
  it.each([true, false])(
    'renders each artifact in a child that loads child.html from the sandbox origin, sandboxed to allow-scripts only (scripts enabled: %s)',
    async (scriptsEnabled) => {
      const frame = await render(connected(), HTML, scriptsEnabled);

      expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
      expect(frame.src).toBe(
        new URL(CHILD_DOCUMENT_PATH, window.location.href).href
      );
      expect(frame.hasAttribute('srcdoc')).toBe(false);
      expect(frame.title).not.toBe('');
    }
  );

  it.each<[string, boolean, (html: string) => string]>([
    ['with the CSP and runtime injected', true, injectFrameRuntime],
    [
      'with scripts off, under a CSP that forbids every script',
      false,
      injectScriptlessCsp,
    ],
  ])(
    'posts the artifact %s to the child once child.html has loaded, and only then',
    async (_case, scriptsEnabled, inject) => {
      const frame = await render(connected(), HTML, scriptsEnabled);
      const postToChild = vi.spyOn(childWindow(frame), 'postMessage');

      expect(postToChild).not.toHaveBeenCalled();
      load(frame);
      load(frame);

      expect(postToChild.mock.calls).toEqual([
        [childDocumentMessage(inject(HTML)), '*'],
      ]);
    }
  );

  it('replaces the previous child on every render, and ignores the loads of a replaced one', async () => {
    const port = connected();
    const first = await render(port, '<p>one</p>');

    const second = await render(port, '<p>two</p>');
    const postToSecond = vi.spyOn(childWindow(second), 'postMessage');
    for (let count = 0; count < 3; count += 1) {
      load(first);
    }

    expect([...document.querySelectorAll('iframe')]).toEqual([second]);
    expect(postToSecond).not.toHaveBeenCalled();
    expect(received(port)).toEqual([]);
  });

  it('removes the child on stop', async () => {
    const port = connected();
    const frame = await render(port);

    send(port, { type: 'stop' });

    await vi.waitFor(() => expect(frame.isConnected).toBe(false));
  });

  it('answers a message it does not understand with an error', async () => {
    const port = connected();

    port.postMessage({ type: 'eval', code: 'alert(1)' });

    await vi.waitFor(() =>
      expect(received(port)).toEqual([
        { type: 'error', message: expect.any(String) },
      ])
    );
    expect(childFrame()).toBeNull();
  });
});

describe('messages from the child', () => {
  it('ignores messages whose source is not the current child', async () => {
    const port = connected();
    const stale = (await render(port, '<p>one</p>')).contentWindow;
    await render(port, '<p>two</p>');

    fromChild({ type: 'resize', height: 10 }, window);
    fromChild({ type: 'resize', height: 20 }, null);
    fromChild({ type: 'resize', height: 30 }, stale);
    fromChild({ type: 'resize', height: 40 });

    expect(received(port)).toEqual([{ type: 'resize', height: 40 }]);
  });

  it('clamps resize to 4000 px and applies it to the child frame', async () => {
    const port = connected();
    const frame = await render(port);

    fromChild({ type: 'resize', height: 5000 });

    expect(received(port)).toEqual([{ type: 'resize', height: 4000 }]);
    expect(frame.style.height).toBe('4000px');
  });

  it("forwards the child's errors but not its ready, which the app already had on connect", async () => {
    const port = connected();
    await render(port);

    fromChild({ type: 'ready' });
    fromChild({ type: 'error', message: 'boom' });
    fromChild({ type: 'navigated-away' });

    expect(received(port)).toEqual([{ type: 'error', message: 'boom' }]);
  });

  it('drops child messages beyond 20 in a rolling second', async () => {
    const port = connected();
    await render(port);

    for (let height = 1; height <= 25; height += 1) {
      fromChild({ type: 'resize', height });
    }
    const firstSecond = received(port);
    clock = 1000;
    fromChild({ type: 'resize', height: 26 });

    expect(firstSecond).toHaveLength(20);
    expect(firstSecond.at(-1)).toEqual({ type: 'resize', height: 20 });
    expect(received(port)).toEqual([{ type: 'resize', height: 26 }]);
  });

  it("keeps the child through child.html's load and the written artifact's load, then removes it and reports navigated-away on a third", async () => {
    const port = connected();
    const frame = await render(port);
    load(frame);
    load(frame);

    expect(frame.isConnected).toBe(true);
    expect(received(port)).toEqual([]);

    load(frame);

    expect(frame.isConnected).toBe(false);
    expect(received(port)).toEqual([{ type: 'navigated-away' }]);
  });
});

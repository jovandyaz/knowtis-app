import {
  MessageChannel,
  receiveMessageOnPort,
  type MessagePort as NodeMessagePort,
} from 'node:worker_threads';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SANDBOX_PROBE_TIMEOUT_MS,
  type SandboxConnectMessage,
  type SandboxHostMessage,
} from '@knowtis/shared-types';

import {
  aliveMessage,
  childDocumentMessage,
  probeMessage,
  writtenMessage,
} from './bridge-protocol';
import { injectFrameRuntime, injectScriptlessCsp } from './inject-csp';
import { parseParentOrigins } from './parent-origins';
import { CHILD_PAGE_PATHS, startShim, type Shim } from './shim';

const PARENT_ORIGIN = 'https://app.example';
const CAPACITOR_IOS_ORIGIN = 'capacitor://localhost';
const CONNECT: SandboxConnectMessage = {
  type: 'knowtis-sandbox:connect',
  version: 1,
};
const HTML = '<p>Artifact</p>';
const PAGE_KINDS: [string, string, boolean, (html: string) => string][] = [
  ['scripts on', CHILD_PAGE_PATHS.scripted, true, injectFrameRuntime],
  ['scripts off', CHILD_PAGE_PATHS.scriptless, false, injectScriptlessCsp],
];

interface Timer {
  due: number;
  callback: () => void;
}

let shim: Shim | undefined;
let clock = 0;
let lastSequence = 0;
let lastTimer = 0;
const timers = new Map<number, Timer>();
const openPorts: NodeMessagePort[] = [];
const childChannels: SyncChannel[] = [];

function setTimer(callback: () => void, delayMs: number): number {
  lastTimer += 1;
  timers.set(lastTimer, { due: clock + delayMs, callback });
  return lastTimer;
}

function clearTimer(timer: number): void {
  timers.delete(timer);
}

function advance(ms: number): void {
  clock += ms;
  for (const [timer, { due, callback }] of timers) {
    if (due <= clock) {
      timers.delete(timer);
      callback();
    }
  }
}

function startTestShim(parentOrigins: readonly string[]): Shim {
  return startShim({
    window,
    parentOrigins,
    now: () => clock,
    setTimer,
    clearTimer,
  });
}

// The shim's channel to each child, delivered synchronously so that a message
// and a load interleave exactly as a test orders them.
class SyncPort {
  onmessage: ((event: MessageEvent) => void) | null = null;
  closed = false;
  peer: SyncPort | null = null;

  postMessage(data: unknown): void {
    if (!this.closed && this.peer !== null && !this.peer.closed) {
      this.peer.onmessage?.(new MessageEvent('message', { data }));
    }
  }

  close(): void {
    this.closed = true;
  }
}

class SyncChannel {
  readonly port1 = new SyncPort();
  readonly port2 = new SyncPort();

  constructor() {
    this.port1.peer = this.port2;
    this.port2.peer = this.port1;
    childChannels.push(this);
  }
}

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

function nextSequence(): number {
  lastSequence += 1;
  return lastSequence;
}

async function render(
  port: NodeMessagePort,
  html = HTML,
  scriptsEnabled = true,
  sequence = nextSequence()
): Promise<HTMLIFrameElement> {
  const previous = childFrame();
  send(port, { type: 'render', sequence, html, scriptsEnabled });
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

interface PostedRender {
  frame: HTMLIFrameElement;
  /** The child's end of the render's channel, as the loader receives it. */
  port: SyncPort;
  sequence: number;
}

async function renderAndPost(
  port: NodeMessagePort,
  scriptsEnabled: boolean
): Promise<PostedRender> {
  const sequence = nextSequence();
  const frame = await render(port, HTML, scriptsEnabled, sequence);
  const postToChild = vi.spyOn(childWindow(frame), 'postMessage');
  load(frame);
  const [[, , [transferred]]] = postToChild.mock.calls as unknown as [
    [unknown, string, [SyncPort]],
  ];
  return { frame, port: transferred, sequence };
}

function toWindow(
  data: unknown,
  source: MessageEventSource | null = childFrame()?.contentWindow ?? null
): void {
  window.dispatchEvent(
    new MessageEvent('message', { origin: 'null', source, data })
  );
}

function confirm({ port }: PostedRender): void {
  port.postMessage(writtenMessage());
}

function answer({ port }: PostedRender): void {
  port.postMessage(aliveMessage());
}

async function confirmedRender(
  port: NodeMessagePort,
  scriptsEnabled = true
): Promise<PostedRender> {
  const posted = await renderAndPost(port, scriptsEnabled);
  confirm(posted);
  return posted;
}

beforeEach(() => {
  vi.stubGlobal('MessageChannel', SyncChannel);
  clock = 0;
  lastSequence = 0;
  lastTimer = 0;
  shim = startTestShim([PARENT_ORIGIN]);
});

afterEach(() => {
  shim?.dispose();
  timers.clear();
  vi.unstubAllGlobals();
  childChannels.splice(0);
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

  it('answers ready over the transferred port to a connect from the Capacitor iOS app when the build lists it', () => {
    shim?.dispose();
    shim = startTestShim(
      parseParentOrigins(`${PARENT_ORIGIN},${CAPACITOR_IOS_ORIGIN}`)
    );

    expect(received(connect({ origin: CAPACITOR_IOS_ORIGIN }))).toEqual([
      { type: 'ready' },
    ]);
  });

  it('ignores a connect from the Capacitor iOS app when the build does not list it, then still accepts a valid one', () => {
    expect(received(connect({ origin: CAPACITOR_IOS_ORIGIN }))).toEqual([]);
    connected();
  });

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
  it.each(PAGE_KINDS)(
    'renders each artifact (%s) in a fresh child that loads %s from the sandbox origin, sandboxed to allow-scripts only',
    async (_kind, path, scriptsEnabled) => {
      const frame = await render(connected(), HTML, scriptsEnabled);

      expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
      expect(frame.src).toBe(new URL(path, window.location.href).href);
      expect(frame.hasAttribute('srcdoc')).toBe(false);
      expect(frame.title).not.toBe('');
    }
  );

  it.each(PAGE_KINDS)(
    'posts the artifact (%s) with its injection and a port of its own to the child once the page has loaded, and only then',
    async (_kind, _path, scriptsEnabled, inject) => {
      const frame = await render(connected(), HTML, scriptsEnabled);
      const postToChild = vi.spyOn(childWindow(frame), 'postMessage');

      expect(postToChild).not.toHaveBeenCalled();
      load(frame);
      load(frame);

      expect(postToChild.mock.calls).toEqual([
        [childDocumentMessage(inject(HTML)), '*', [childChannels[0]?.port2]],
      ]);
    }
  );

  it('opens a new channel for every render and closes the one of the child it removes', async () => {
    const port = connected();
    const first = await renderAndPost(port, true);
    const second = await renderAndPost(port, true);

    expect(second.port).not.toBe(first.port);
    expect(childChannels.map(({ port1 }) => port1.closed)).toEqual([
      true,
      false,
    ]);

    send(port, { type: 'stop' });

    await vi.waitFor(() => expect(childChannels[1]?.port1.closed).toBe(true));
  });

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
  it("relays only what arrives on the current render's port, never a message posted to the window", async () => {
    const port = connected();
    const stale = await confirmedRender(port);
    const current = await confirmedRender(port);

    toWindow({ type: 'resize', height: 10 }, window);
    toWindow({ type: 'resize', height: 20 }, null);
    toWindow({ type: 'resize', height: 30 });
    stale.port.postMessage({ type: 'resize', height: 40 });
    current.port.postMessage({ type: 'resize', height: 50 });

    expect(received(port)).toEqual([
      { type: 'resize', height: 50, sequence: current.sequence },
    ]);
  });

  it('clamps resize to 4000 px and applies it to the child frame', async () => {
    const port = connected();
    const { frame, port: child, sequence } = await confirmedRender(port);

    child.postMessage({ type: 'resize', height: 5000 });

    expect(received(port)).toEqual([
      { type: 'resize', height: 4000, sequence },
    ]);
    expect(frame.style.height).toBe('4000px');
  });

  it("forwards the child's errors and containment failures but not its ready, which the app already had on connect", async () => {
    const port = connected();
    const { port: child, sequence } = await confirmedRender(port);

    child.postMessage({ type: 'ready' });
    child.postMessage({ type: 'error', message: 'boom' });
    child.postMessage({ type: 'uncontained', message: 'host is missing' });
    child.postMessage({ type: 'navigated-away' });

    expect(received(port)).toEqual([
      { type: 'error', message: 'boom', sequence },
      { type: 'uncontained', message: 'host is missing', sequence },
    ]);
  });

  it('drops child messages beyond 20 in a rolling second', async () => {
    const port = connected();
    const { port: child, sequence } = await confirmedRender(port);

    for (let height = 1; height <= 25; height += 1) {
      child.postMessage({ type: 'resize', height });
    }
    const firstSecond = received(port);
    clock = 1000;
    child.postMessage({ type: 'resize', height: 26 });

    expect(firstSecond).toHaveLength(20);
    expect(firstSecond.at(-1)).toEqual({
      type: 'resize',
      height: 20,
      sequence,
    });
    expect(received(port)).toEqual([{ type: 'resize', height: 26, sequence }]);
  });

  describe.each(PAGE_KINDS)('%s', (_kind, _path, scriptsEnabled) => {
    it('relays nothing from a child until its loader confirms the render on the port, which a document that replaced the written one cannot reach', async () => {
      const port = connected();
      const posted = await renderAndPost(port, scriptsEnabled);

      load(posted.frame);
      posted.port.postMessage({ type: 'resize', height: 10 });
      posted.port.postMessage({ type: 'error', message: 'before' });
      toWindow(writtenMessage());
      posted.port.postMessage({
        type: 'error',
        message: 'confirmed on the window',
      });
      expect(received(port)).toEqual([]);
      expect(posted.frame.style.height).toBe('');

      confirm(posted);
      posted.port.postMessage({ type: 'resize', height: 20 });
      expect(received(port)).toEqual([
        { type: 'resize', height: 20, sequence: posted.sequence },
      ]);
    });

    it('relays nothing more from a frame once a load that no one answered removed it', async () => {
      const port = connected();
      const posted = await confirmedRender(port, scriptsEnabled);

      load(posted.frame);
      advance(SANDBOX_PROBE_TIMEOUT_MS);
      posted.port.postMessage({ type: 'resize', height: 10 });
      toWindow({ type: 'error', message: 'after' }, childWindow(posted.frame));

      expect(received(port)).toEqual([
        { type: 'navigated-away', sequence: posted.sequence },
      ]);
    });

    it("does not take a replaced child's confirmation for the current child's", async () => {
      const port = connected();
      const first = await renderAndPost(port, scriptsEnabled);
      const second = await renderAndPost(port, scriptsEnabled);

      confirm(first);
      second.port.postMessage({ type: 'resize', height: 10 });

      expect(received(port)).toEqual([]);
    });
  });
});

describe('navigation guard', () => {
  function expectKept(port: NodeMessagePort, frame: HTMLIFrameElement): void {
    expect(frame.isConnected).toBe(true);
    expect(received(port)).toEqual([]);
  }

  function expectNavigatedAway(
    port: NodeMessagePort,
    { frame, sequence }: PostedRender
  ): void {
    expect(frame.isConnected).toBe(false);
    expect(received(port)).toEqual([{ type: 'navigated-away', sequence }]);
  }

  describe.each(PAGE_KINDS)('%s', (_kind, _path, scriptsEnabled) => {
    it.each<[string, (posted: PostedRender) => void]>([
      [
        'the load of its write comes before the confirmation and is answered',
        (posted) => {
          load(posted.frame);
          answer(posted);
          confirm(posted);
        },
      ],
      [
        'the load of its write comes after the confirmation, as full Chromium delivers it from an out-of-process child, and is answered',
        (posted) => {
          confirm(posted);
          load(posted.frame);
          answer(posted);
        },
      ],
      ['its write fires no load', (posted) => confirm(posted)],
      [
        'the answer arrives just before the deadline',
        (posted) => {
          confirm(posted);
          load(posted.frame);
          advance(SANDBOX_PROBE_TIMEOUT_MS - 1);
          answer(posted);
        },
      ],
      [
        'every load after the first is answered, whatever their order with the confirmation',
        (posted) => {
          load(posted.frame);
          confirm(posted);
          load(posted.frame);
          answer(posted);
          answer(posted);
        },
      ],
    ])(
      'keeps the child, with nothing reported past the deadline, when %s',
      async (_case, events) => {
        const port = connected();
        const posted = await renderAndPost(port, scriptsEnabled);

        events(posted);
        advance(SANDBOX_PROBE_TIMEOUT_MS);

        expectKept(port, posted.frame);
      }
    );

    it("asks on the render's port, never through the child's window, once for each load after the first", async () => {
      const port = connected();
      const posted = await renderAndPost(port, scriptsEnabled);
      const postToChild = vi
        .spyOn(childWindow(posted.frame), 'postMessage')
        .mockClear();
      const asked = vi.fn<(event: MessageEvent) => void>();
      posted.port.onmessage = asked;

      load(posted.frame);
      load(posted.frame);

      expect(postToChild).not.toHaveBeenCalled();
      expect(asked.mock.calls.map(([event]) => event.data)).toEqual([
        probeMessage(),
        probeMessage(),
      ]);
    });

    it('removes the child and reports it at the deadline when no one answers a load after the confirmation', async () => {
      const port = connected();
      const posted = await renderAndPost(port, scriptsEnabled);

      confirm(posted);
      load(posted.frame);
      advance(SANDBOX_PROBE_TIMEOUT_MS - 1);
      expectKept(port, posted.frame);

      advance(1);
      expectNavigatedAway(port, posted);
    });

    it('removes the child once when two loads before any confirmation go unanswered, and relays nothing a later confirmation would have opened', async () => {
      const port = connected();
      const posted = await renderAndPost(port, scriptsEnabled);

      load(posted.frame);
      load(posted.frame);
      advance(SANDBOX_PROBE_TIMEOUT_MS);
      expectNavigatedAway(port, posted);

      confirm(posted);
      posted.port.postMessage({ type: 'resize', height: 10 });
      advance(SANDBOX_PROBE_TIMEOUT_MS);
      expect(received(port)).toEqual([]);
    });

    it.each<[string, (posted: PostedRender) => void]>([
      [
        'answered the load of its write, then not the load of a navigation',
        (posted) => {
          load(posted.frame);
          answer(posted);
          confirm(posted);
          load(posted.frame);
        },
      ],
      [
        'answered once after two loads, matching the first',
        (posted) => {
          confirm(posted);
          load(posted.frame);
          load(posted.frame);
          answer(posted);
        },
      ],
      [
        'answered before any load asked, which counts for no later one',
        (posted) => {
          confirm(posted);
          answer(posted);
          answer(posted);
          load(posted.frame);
        },
      ],
    ])(
      'removes the child at the deadline when it %s',
      async (_case, events) => {
        const port = connected();
        const posted = await renderAndPost(port, scriptsEnabled);

        events(posted);
        advance(SANDBOX_PROBE_TIMEOUT_MS);

        expectNavigatedAway(port, posted);
      }
    );

    it.each<[string, (posted: PostedRender) => void]>([
      [
        'posted to the window by the child',
        ({ frame }) => toWindow(aliveMessage(), frame.contentWindow),
      ],
      [
        'posted to the window by another window',
        () => toWindow(aliveMessage(), window),
      ],
      ['on the port that is the confirmation', (posted) => confirm(posted)],
      [
        'confirming on the window',
        ({ frame }) => toWindow(writtenMessage(), frame.contentWindow),
      ],
      [
        'of another type on the port',
        ({ port }) => port.postMessage({ type: 'resize', height: 10 }),
      ],
    ])(
      'does not take a message %s for an answer, so the load is still reported',
      async (_case, forge) => {
        const port = connected();
        const posted = await renderAndPost(port, scriptsEnabled);

        load(posted.frame);
        forge(posted);
        advance(SANDBOX_PROBE_TIMEOUT_MS);

        expect(received(port)).toContainEqual({
          type: 'navigated-away',
          sequence: posted.sequence,
        });
        expect(posted.frame.isConnected).toBe(false);
      }
    );

    it("does not take a replaced child's answer for the current child's", async () => {
      const port = connected();
      const first = await renderAndPost(port, scriptsEnabled);
      const second = await renderAndPost(port, scriptsEnabled);

      load(second.frame);
      answer(first);
      advance(SANDBOX_PROBE_TIMEOUT_MS);

      expectNavigatedAway(port, second);
    });

    it.each<[string, (port: NodeMessagePort) => Promise<unknown>]>([
      ['a new render', (port) => renderAndPost(port, scriptsEnabled)],
      [
        'stop',
        async (port) => {
          send(port, { type: 'stop' });
          await vi.waitFor(() => expect(childFrame()).toBeNull());
        },
      ],
    ])(
      'cancels the pending question when %s removes the child, so nothing is reported about it',
      async (_case, remove) => {
        const port = connected();
        const posted = await renderAndPost(port, scriptsEnabled);

        load(posted.frame);
        await remove(port);
        advance(SANDBOX_PROBE_TIMEOUT_MS);

        expect(received(port)).toEqual([]);
      }
    );

    it('forwards nothing to the app for a confirmation or an answer', async () => {
      const port = connected();
      const posted = await renderAndPost(port, scriptsEnabled);

      confirm(posted);
      load(posted.frame);
      answer(posted);

      expect(received(port)).toEqual([]);
    });
  });
});

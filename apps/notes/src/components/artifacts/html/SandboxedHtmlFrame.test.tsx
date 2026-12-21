import { useLayoutEffect, type ReactNode } from 'react';

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SANDBOX_CONNECT_MESSAGE_TYPE,
  SANDBOX_MAX_HEIGHT_PX,
  SANDBOX_PROTOCOL_VERSION,
} from '@knowtis/shared-types';

import {
  DEFAULT_FRAME_HEIGHT_PX,
  SandboxedHtmlFrame,
  SHIM_READY_TIMEOUT_MS,
  type SandboxedHtmlFrameProps,
} from './SandboxedHtmlFrame';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const SANDBOX_ORIGIN = 'https://sandbox.example';
const FRAME_URL = `${SANDBOX_ORIGIN}/v1/frame.html`;
const TITLE = 'Budget chart';
const HTML = '<p>Artifact</p>';
const NEXT_HTML = '<p>Artifact, streamed further</p>';
const CONNECT = {
  type: SANDBOX_CONNECT_MESSAGE_TYPE,
  version: SANDBOX_PROTOCOL_VERSION,
};
const NAVIGATED_AWAY_TITLE = 'ai.artifacts.html.navigatedAway.title';
const UNAVAILABLE_TITLE = 'ai.artifacts.html.unavailable.title';
const UNCONTAINED_TITLE = 'ai.artifacts.html.uncontained.title';
const UNCONTAINED_ERROR =
  'The sandbox could not contain this artifact, so its scripts are blocked: TypeError: host is missing';
const MAX_DELIVERY_TURNS = 100;
const RUN_LABEL = 'ai.artifacts.html.runCover.run';
const RUN_COVER_MESSAGE = 'ai.artifacts.html.runCover.message';
const PORT_DELIVERY_WAIT_MS = 20;
const NOT_AN_ORIGIN =
  /^VITE_ARTIFACT_SANDBOX_ORIGIN must be the exact http\(s\) origin of the artifact sandbox/;
const THE_APP_SITE =
  /^VITE_ARTIFACT_SANDBOX_ORIGIN must be on another site than the app's, not on its host or a subdomain of it, or artifacts would run on the app's site/;

interface Shim {
  port: MessagePort;
  received: unknown[];
  send: (message: unknown) => void;
  /** Sends `message` about the last render the shim received, as the shim does. */
  report: (message: object) => void;
}

interface ExpectedRender {
  type: 'render';
  sequence: unknown;
  html: string;
  scriptsEnabled: boolean;
}

function renderOf(html: string, scriptsEnabled: boolean): ExpectedRender {
  return {
    type: 'render',
    sequence: expect.any(Number),
    html,
    scriptsEnabled,
  };
}

function lastSequence(received: unknown[]): number {
  const last: unknown = received.at(-1);
  if (
    typeof last !== 'object' ||
    last === null ||
    !('sequence' in last) ||
    typeof last.sequence !== 'number'
  ) {
    throw new Error('the shim has received no render');
  }
  return last.sequence;
}

const openPorts: MessagePort[] = [];

function captureAppPorts(): MessagePort[] {
  const ports: MessagePort[] = [];
  const Channel = MessageChannel;
  vi.stubGlobal(
    'MessageChannel',
    class extends Channel {
      constructor() {
        super();
        ports.push(this.port1);
      }
    }
  );
  return ports;
}

function deliverNow(port: MessagePort | undefined, data: unknown): void {
  if (port?.onmessage == null) {
    throw new Error('the app is not listening on this port');
  }
  port.onmessage(new MessageEvent('message', { data }));
}

const NOTHING = () => undefined;

interface DuringCommitProps {
  onCommit: () => void;
  children: ReactNode;
}

// A parent's layout effect runs after its children's and before any passive effect, which is
// the window a port message can land in once React has committed new props.
function DuringCommit({ onCommit, children }: DuringCommitProps) {
  useLayoutEffect(() => onCommit(), [onCommit]);
  return children;
}

function frame(): HTMLIFrameElement {
  const element = screen.getByTitle(TITLE);
  if (!(element instanceof HTMLIFrameElement)) {
    throw new Error('the artifact frame is not an iframe');
  }
  return element;
}

function spyOnShimWindow(element: HTMLIFrameElement) {
  const shimWindow = element.contentWindow;
  if (shimWindow === null) {
    throw new Error('the artifact frame has no window');
  }
  return vi.spyOn(shimWindow, 'postMessage').mockImplementation(() => {});
}

function connectShim(element: HTMLIFrameElement = frame()): Shim {
  const postToShim = spyOnShimWindow(element);
  element.dispatchEvent(new Event('load'));
  expect(postToShim).toHaveBeenCalledTimes(1);
  const call: unknown[] = postToShim.mock.calls[0] ?? [];
  const [message, targetOrigin, transfer] = call;
  expect(message).toEqual(CONNECT);
  expect(targetOrigin).toBe(SANDBOX_ORIGIN);
  if (!Array.isArray(transfer) || transfer.length !== 1) {
    throw new Error('the connect message must transfer exactly one port');
  }
  const port: MessagePort = transfer[0];
  openPorts.push(port);
  const received: unknown[] = [];
  port.onmessage = (event: MessageEvent) => received.push(event.data);
  return {
    port,
    received,
    send: (data) => port.postMessage(data),
    report: (data) =>
      port.postMessage({ ...data, sequence: lastSequence(received) }),
  };
}

// Fake timers leave waitFor without a clock, so port delivery is awaited turn by turn instead.
async function untilReceived(shim: Shim, count: number): Promise<void> {
  for (let turn = 0; shim.received.length < count; turn += 1) {
    if (turn === MAX_DELIVERY_TURNS) {
      throw new Error(`the shim received ${shim.received.length} of ${count}`);
    }
    await new Promise((done) => setImmediate(done));
  }
}

function settle(): Promise<void> {
  return new Promise((done) => setTimeout(done, PORT_DELIVERY_WAIT_MS));
}

async function readyShim(html = HTML): Promise<Shim> {
  const shim = connectShim();
  shim.send({ type: 'ready' });
  await waitFor(() => expect(shim.received).toEqual([renderOf(html, false)]));
  return shim;
}

function runButton(): HTMLElement {
  return screen.getByRole('button', { name: RUN_LABEL });
}

async function runScripts(shim: Shim, html = HTML): Promise<void> {
  fireEvent.click(runButton());
  await waitFor(() =>
    expect(shim.received.at(-1)).toEqual(renderOf(html, true))
  );
}

describe('SandboxedHtmlFrame', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_ARTIFACT_SANDBOX_ORIGIN', SANDBOX_ORIGIN);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const port of openPorts.splice(0)) {
      port.close();
    }
  });

  it('embeds the shim from the configured sandbox origin, sandboxed, with no permissions and no referrer', () => {
    render(<SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />);

    const element = frame();
    expect(element).toHaveAttribute('src', FRAME_URL);
    expect(element).toHaveAttribute(
      'sandbox',
      'allow-scripts allow-same-origin'
    );
    expect(element).toHaveAttribute('allow', '');
    expect(element).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(element).toHaveAttribute('loading', 'lazy');
  });

  it.each([
    ['unset', '', NOT_AN_ORIGIN],
    ['a bare host', 'sandbox.example', NOT_AN_ORIGIN],
    ['a URL with a path', `${SANDBOX_ORIGIN}/v1`, NOT_AN_ORIGIN],
    ['a non-web scheme', 'ftp://sandbox.example', NOT_AN_ORIGIN],
    ["the app's own origin", window.location.origin, THE_APP_SITE],
    [
      "the app's host on another port",
      `${window.location.protocol}//${window.location.hostname}:4500`,
      THE_APP_SITE,
    ],
    [
      "the app's host over another scheme",
      `https://${window.location.host}`,
      THE_APP_SITE,
    ],
    [
      "a subdomain of the app's host",
      `${window.location.protocol}//sandbox.${window.location.host}`,
      THE_APP_SITE,
    ],
  ])(
    'refuses to render when the sandbox origin is %s',
    (_case, origin, reason) => {
      vi.stubEnv('VITE_ARTIFACT_SANDBOX_ORIGIN', origin);
      vi.spyOn(console, 'error').mockImplementation(() => {});

      expect(() =>
        render(<SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />)
      ).toThrow(reason);
    }
  );

  it("embeds the shim from a host whose name only ends with the app's host name", () => {
    const origin = `${window.location.protocol}//sandbox${window.location.host}`;
    vi.stubEnv('VITE_ARTIFACT_SANDBOX_ORIGIN', origin);

    render(<SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />);

    expect(frame()).toHaveAttribute('src', `${origin}/v1/frame.html`);
  });

  it('connects once the shim has loaded, by transferring a port to the exact sandbox origin, and sends nothing before the shim is ready', async () => {
    render(<SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />);

    const shim = connectShim();
    await settle();

    expect(shim.received).toEqual([]);
  });

  it('holds artifact changes until the shim is ready, then sends only the latest', async () => {
    const { rerender } = render(
      <SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />
    );
    const shim = connectShim();

    rerender(
      <SandboxedHtmlFrame
        html={NEXT_HTML}
        scriptsEnabled={false}
        title={TITLE}
      />
    );
    await settle();
    expect(shim.received).toEqual([]);

    shim.send({ type: 'ready' });
    await waitFor(() =>
      expect(shim.received).toEqual([renderOf(NEXT_HTML, false)])
    );
  });

  it('sends the artifact over the port once the shim is ready, and again when it changes', async () => {
    const { rerender } = render(
      <SandboxedHtmlFrame html={HTML} scriptsEnabled={false} title={TITLE} />
    );
    const shim = await readyShim();

    rerender(
      <SandboxedHtmlFrame
        html={NEXT_HTML}
        scriptsEnabled={false}
        title={TITLE}
      />
    );

    await waitFor(() =>
      expect(shim.received).toEqual([
        renderOf(HTML, false),
        renderOf(NEXT_HTML, false),
      ])
    );
  });

  describe('run cover', () => {
    it('renders a scripted artifact scripts-off under a cover that says it may connect to the internet, and posts no scripted render before the click', async () => {
      render(<SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />);
      const shim = await readyShim();

      expect(runButton()).toBeVisible();
      expect(screen.getByText(RUN_COVER_MESSAGE)).toBeVisible();
      await settle();
      expect(shim.received).toEqual([renderOf(HTML, false)]);
    });

    it('posts a scripts-on render once the user clicks the run button, and lifts the cover', async () => {
      render(<SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />);
      const shim = await readyShim();

      await runScripts(shim);

      expect(shim.received).toHaveLength(2);
      expect(
        screen.queryByRole('button', { name: RUN_LABEL })
      ).not.toBeInTheDocument();
      expect(frame()).not.toHaveAttribute('inert');
    });

    it('holds a click made before the shim is ready, then sends only the scripted render', async () => {
      render(<SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />);
      const shim = connectShim();

      fireEvent.click(runButton());
      shim.send({ type: 'ready' });

      await waitFor(() =>
        expect(shim.received).toEqual([renderOf(HTML, true)])
      );
    });

    it('covers new HTML again and renders it scripts-off until the next click', async () => {
      const { rerender } = render(
        <SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />
      );
      const shim = await readyShim();
      await runScripts(shim);

      rerender(
        <SandboxedHtmlFrame html={NEXT_HTML} scriptsEnabled title={TITLE} />
      );

      await waitFor(() =>
        expect(shim.received.at(-1)).toEqual(renderOf(NEXT_HTML, false))
      );
      expect(runButton()).toBeVisible();
      await runScripts(shim, NEXT_HTML);
    });

    it.each<[string, Partial<SandboxedHtmlFrameProps>]>([
      ['other HTML', { html: NEXT_HTML }],
      ['scripts turned off', { scriptsEnabled: false }],
    ])(
      'asks for a new click when the HTML it ran is shown again after %s',
      async (_case, between) => {
        const props: SandboxedHtmlFrameProps = {
          html: HTML,
          scriptsEnabled: true,
          title: TITLE,
        };
        const { rerender } = render(<SandboxedHtmlFrame {...props} />);
        const shim = await readyShim();
        await runScripts(shim);

        rerender(<SandboxedHtmlFrame {...props} {...between} />);
        await waitFor(() => expect(shim.received).toHaveLength(3));
        rerender(<SandboxedHtmlFrame {...props} />);
        await settle();

        expect(shim.received.at(-1)).toEqual(renderOf(HTML, false));
        expect(shim.received.slice(3)).not.toContainEqual(renderOf(HTML, true));
        expect(runButton()).toBeVisible();
        expect(frame()).toHaveAttribute('inert');
      }
    );

    it('shows no cover and keeps the render scripts-off when scripts are disabled', async () => {
      render(
        <SandboxedHtmlFrame html={HTML} scriptsEnabled={false} title={TITLE} />
      );
      const shim = await readyShim();
      await settle();

      expect(
        screen.queryByRole('button', { name: RUN_LABEL })
      ).not.toBeInTheDocument();
      expect(frame()).not.toHaveAttribute('inert');
      expect(shim.received).toHaveLength(1);
    });

    it('makes the covered frame inert and leaves the run button reachable by keyboard, with nothing trapping focus', async () => {
      const user = userEvent.setup();
      render(
        <>
          <button type="button">before</button>
          <SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />
          <button type="button">after</button>
        </>
      );
      screen.getByRole('button', { name: 'before' }).focus();

      expect(frame()).toHaveAttribute('inert');
      await user.tab();
      expect(runButton()).toHaveFocus();
      await user.tab();
      expect(screen.getByRole('button', { name: 'after' })).toHaveFocus();
    });
  });

  it.each([
    ['another origin', 'https://evil.example'],
    ['the sandbox origin', SANDBOX_ORIGIN],
  ])(
    'ignores a ready posted to its window from %s, since only the port speaks for the shim',
    async (_case, origin) => {
      render(<SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />);
      const shim = connectShim();

      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'ready' },
          origin,
          source: frame().contentWindow,
        })
      );
      await settle();

      expect(shim.received).toEqual([]);
    }
  );

  it('sizes the frame to the height the shim reports, clamped to the maximum', async () => {
    render(<SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />);
    const shim = await readyShim();
    await runScripts(shim);

    shim.report({ type: 'resize', height: 321 });
    await waitFor(() => expect(frame().style.height).toBe('321px'));

    shim.report({ type: 'resize', height: SANDBOX_MAX_HEIGHT_PX * 10 });
    await waitFor(() =>
      expect(frame().style.height).toBe(`${SANDBOX_MAX_HEIGHT_PX}px`)
    );
  });

  it('returns the frame to its default height when a scripts-off render follows, as that render reports none', async () => {
    const { rerender } = render(
      <SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />
    );
    const shim = await readyShim();
    await runScripts(shim);
    shim.report({ type: 'resize', height: 321 });
    await waitFor(() => expect(frame().style.height).toBe('321px'));

    rerender(
      <SandboxedHtmlFrame html={HTML} scriptsEnabled={false} title={TITLE} />
    );

    await waitFor(() =>
      expect(frame().style.height).toBe(`${DEFAULT_FRAME_HEIGHT_PX}px`)
    );
  });

  it('starts each newly posted render at the default height, until that render reports its own', async () => {
    const { rerender } = render(
      <SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />
    );
    const shim = await readyShim();
    await runScripts(shim);
    shim.report({ type: 'resize', height: 321 });
    await waitFor(() => expect(frame().style.height).toBe('321px'));

    rerender(
      <SandboxedHtmlFrame html={NEXT_HTML} scriptsEnabled title={TITLE} />
    );
    await runScripts(shim, NEXT_HTML);

    expect(frame().style.height).toBe(`${DEFAULT_FRAME_HEIGHT_PX}px`);
    shim.report({ type: 'resize', height: 322 });
    await waitFor(() => expect(frame().style.height).toBe('322px'));
  });

  it('starts at the default height again when a reloaded shim gets the render once more', async () => {
    render(<SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />);
    const first = await readyShim();
    await runScripts(first);
    first.report({ type: 'resize', height: 321 });
    await waitFor(() => expect(frame().style.height).toBe('321px'));
    vi.restoreAllMocks();

    const second = connectShim();
    second.send({ type: 'ready' });

    await waitFor(() =>
      expect(second.received).toEqual([renderOf(HTML, true)])
    );
    expect(frame().style.height).toBe(`${DEFAULT_FRAME_HEIGHT_PX}px`);
  });

  it.each<[string, unknown]>([
    ['an unknown type', { type: 'navigate', url: 'https://evil.example' }],
    ['a resize without a numeric height', { type: 'resize', height: '9px' }],
    ['an error without a string message', { type: 'error', message: 7 }],
    [
      'a resize without the sequence of a render',
      { type: 'resize', height: 9 },
    ],
    [
      'a navigated-away without the sequence of a render',
      { type: 'navigated-away' },
    ],
    [
      'a navigated-away with a sequence that is not a number',
      { type: 'navigated-away', sequence: '1' },
    ],
    [
      'an uncontained without the sequence of a render',
      { type: 'uncontained', message: UNCONTAINED_ERROR },
    ],
    [
      'an uncontained without a string message',
      { type: 'uncontained', message: 7, sequence: 0 },
    ],
    ['a non-object', 'ready'],
  ])('ignores %s from the shim', async (_case, message) => {
    const onError = vi.fn();
    render(
      <SandboxedHtmlFrame
        html={HTML}
        scriptsEnabled
        title={TITLE}
        onError={onError}
      />
    );
    const shim = await readyShim();
    await runScripts(shim);
    const heightBefore = frame().style.height;

    shim.send(message);
    await settle();

    expect(frame().style.height).toBe(heightBefore);
    expect(onError).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(shim.received).toHaveLength(2);
  });

  it('reports the errors the shim forwards', async () => {
    const onError = vi.fn();
    render(
      <SandboxedHtmlFrame
        html={HTML}
        scriptsEnabled
        title={TITLE}
        onError={onError}
      />
    );
    const shim = await readyShim();

    shim.report({
      type: 'error',
      message: 'ReferenceError: chart is not defined',
    });

    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        'ReferenceError: chart is not defined'
      )
    );
  });

  it('replaces the frame with an error and reports it when the sandbox could not contain the render it shows', async () => {
    const onError = vi.fn();
    render(
      <SandboxedHtmlFrame
        html={HTML}
        scriptsEnabled
        title={TITLE}
        onError={onError}
      />
    );
    const shim = await readyShim();
    await runScripts(shim);

    shim.report({ type: 'uncontained', message: UNCONTAINED_ERROR });

    expect(await screen.findByRole('alert')).toHaveTextContent(
      UNCONTAINED_TITLE
    );
    expect(screen.queryByTitle(TITLE)).not.toBeInTheDocument();
    expect(onError).toHaveBeenCalledExactlyOnceWith(UNCONTAINED_ERROR);
  });

  it('replaces the frame with a warning when the artifact tried to leave, and renders nothing more of it', async () => {
    const { rerender } = render(
      <SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />
    );
    const shim = await readyShim();

    shim.report({ type: 'navigated-away' });

    expect(await screen.findByRole('alert')).toHaveTextContent(
      NAVIGATED_AWAY_TITLE
    );
    expect(screen.queryByTitle(TITLE)).not.toBeInTheDocument();
    rerender(
      <SandboxedHtmlFrame html={HTML} scriptsEnabled={false} title={TITLE} />
    );
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent(NAVIGATED_AWAY_TITLE);
    expect(shim.received).toHaveLength(1);
  });

  it('keeps rendering, with no warning, when the navigated-away is about a render it has since replaced', async () => {
    const { rerender } = render(
      <SandboxedHtmlFrame html={HTML} scriptsEnabled={false} title={TITLE} />
    );
    const shim = await readyShim();
    const replaced = lastSequence(shim.received);
    rerender(
      <SandboxedHtmlFrame
        html={NEXT_HTML}
        scriptsEnabled={false}
        title={TITLE}
      />
    );
    await waitFor(() =>
      expect(shim.received.at(-1)).toEqual(renderOf(NEXT_HTML, false))
    );

    shim.send({ type: 'navigated-away', sequence: replaced });
    await settle();

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(frame()).toBeInTheDocument();
    shim.report({ type: 'navigated-away' });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      NAVIGATED_AWAY_TITLE
    );
  });

  describe('when the shim speaks while a props change commits', () => {
    it('answers a ready with the display it now shows, never the scripted one it replaced', async () => {
      const appPorts = captureAppPorts();
      const { rerender } = render(
        <DuringCommit onCommit={NOTHING}>
          <SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />
        </DuringCommit>
      );
      const shim = connectShim();
      fireEvent.click(runButton());

      rerender(
        <DuringCommit
          onCommit={() => deliverNow(appPorts[0], { type: 'ready' })}
        >
          <SandboxedHtmlFrame
            html={HTML}
            scriptsEnabled={false}
            title={TITLE}
          />
        </DuringCommit>
      );
      await settle();

      expect(shim.received).toEqual([renderOf(HTML, false)]);
    });

    it('treats a navigated-away about the render it replaced as stale, and sends the new one', async () => {
      const appPorts = captureAppPorts();
      const { rerender } = render(
        <DuringCommit onCommit={NOTHING}>
          <SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />
        </DuringCommit>
      );
      const shim = await readyShim();
      await runScripts(shim);
      const replaced = lastSequence(shim.received);

      rerender(
        <DuringCommit
          onCommit={() =>
            deliverNow(appPorts[0], {
              type: 'navigated-away',
              sequence: replaced,
            })
          }
        >
          <SandboxedHtmlFrame
            html={HTML}
            scriptsEnabled={false}
            title={TITLE}
          />
        </DuringCommit>
      );

      await waitFor(() =>
        expect(shim.received.at(-1)).toEqual(renderOf(HTML, false))
      );
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  it('ignores the heights, errors and containment failures the shim reports about a render it has since replaced', async () => {
    const onError = vi.fn();
    const { rerender } = render(
      <SandboxedHtmlFrame
        html={HTML}
        scriptsEnabled
        title={TITLE}
        onError={onError}
      />
    );
    const shim = await readyShim();
    await runScripts(shim);
    const replaced = lastSequence(shim.received);
    rerender(
      <SandboxedHtmlFrame
        html={NEXT_HTML}
        scriptsEnabled
        title={TITLE}
        onError={onError}
      />
    );
    await waitFor(() =>
      expect(shim.received.at(-1)).toEqual(renderOf(NEXT_HTML, false))
    );
    await runScripts(shim, NEXT_HTML);

    shim.send({ type: 'resize', height: 321, sequence: replaced });
    shim.send({ type: 'error', message: 'stale', sequence: replaced });
    shim.send({ type: 'uncontained', message: 'stale', sequence: replaced });
    await settle();

    expect(frame().style.height).toBe(`${DEFAULT_FRAME_HEIGHT_PX}px`);
    expect(onError).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    shim.report({ type: 'resize', height: 322 });
    await waitFor(() => expect(frame().style.height).toBe('322px'));
  });

  it('renders a new artifact in a fresh shim after the previous one tried to leave', async () => {
    const { rerender } = render(
      <SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />
    );
    const first = await readyShim();
    first.report({ type: 'navigated-away' });
    await screen.findByRole('alert');

    rerender(
      <SandboxedHtmlFrame html={NEXT_HTML} scriptsEnabled title={TITLE} />
    );

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    const second = connectShim();
    second.send({ type: 'ready' });
    await waitFor(() =>
      expect(second.received).toEqual([renderOf(NEXT_HTML, false)])
    );
    expect(first.received).toHaveLength(1);
  });

  it('renders HTML that tried to leave once more when it comes back after other HTML, as a new display', async () => {
    const { rerender } = render(
      <SandboxedHtmlFrame html={HTML} scriptsEnabled={false} title={TITLE} />
    );
    const first = await readyShim();
    first.report({ type: 'navigated-away' });
    await screen.findByRole('alert');
    rerender(
      <SandboxedHtmlFrame
        html={NEXT_HTML}
        scriptsEnabled={false}
        title={TITLE}
      />
    );
    const second = connectShim();
    second.send({ type: 'ready' });
    await waitFor(() =>
      expect(second.received).toEqual([renderOf(NEXT_HTML, false)])
    );

    rerender(
      <SandboxedHtmlFrame html={HTML} scriptsEnabled={false} title={TITLE} />
    );

    await waitFor(() =>
      expect(second.received.at(-1)).toEqual(renderOf(HTML, false))
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  describe('when the shim does not answer', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('replaces the frame with an error and reports it once no ready arrives in time after the frame loads', () => {
      const onError = vi.fn();
      render(
        <SandboxedHtmlFrame
          html={HTML}
          scriptsEnabled
          title={TITLE}
          onError={onError}
        />
      );
      connectShim();

      act(() => vi.advanceTimersByTime(SHIM_READY_TIMEOUT_MS - 1));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      act(() => vi.advanceTimersByTime(1));

      expect(screen.getByRole('alert')).toHaveTextContent(UNAVAILABLE_TITLE);
      expect(screen.queryByTitle(TITLE)).not.toBeInTheDocument();
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(String));
    });

    it('shows no error when ready arrives in time', async () => {
      const onError = vi.fn();
      render(
        <SandboxedHtmlFrame
          html={HTML}
          scriptsEnabled
          title={TITLE}
          onError={onError}
        />
      );
      const shim = connectShim();

      shim.send({ type: 'ready' });
      await untilReceived(shim, 1);
      act(() => vi.advanceTimersByTime(SHIM_READY_TIMEOUT_MS));

      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(onError).not.toHaveBeenCalled();
    });

    it('renders HTML it could not show once more when it comes back after other HTML, as a new display', async () => {
      const { rerender } = render(
        <SandboxedHtmlFrame html={HTML} scriptsEnabled={false} title={TITLE} />
      );
      connectShim();
      act(() => vi.advanceTimersByTime(SHIM_READY_TIMEOUT_MS));
      expect(screen.getByRole('alert')).toHaveTextContent(UNAVAILABLE_TITLE);
      rerender(
        <SandboxedHtmlFrame
          html={NEXT_HTML}
          scriptsEnabled={false}
          title={TITLE}
        />
      );
      const shim = connectShim();
      shim.send({ type: 'ready' });
      await untilReceived(shim, 1);

      rerender(
        <SandboxedHtmlFrame html={HTML} scriptsEnabled={false} title={TITLE} />
      );
      await untilReceived(shim, 2);

      expect(shim.received.at(-1)).toEqual(renderOf(HTML, false));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('starts the wait again when the shim reloads', () => {
      render(<SandboxedHtmlFrame html={HTML} scriptsEnabled title={TITLE} />);
      connectShim();
      act(() => vi.advanceTimersByTime(SHIM_READY_TIMEOUT_MS - 1));
      vi.restoreAllMocks();

      connectShim();
      act(() => vi.advanceTimersByTime(SHIM_READY_TIMEOUT_MS - 1));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      act(() => vi.advanceTimersByTime(1));

      expect(screen.getByRole('alert')).toHaveTextContent(UNAVAILABLE_TITLE);
    });
  });

  it('connects again when the shim reloads, and no longer listens to the old port', async () => {
    const onError = vi.fn();
    render(
      <SandboxedHtmlFrame
        html={HTML}
        scriptsEnabled
        title={TITLE}
        onError={onError}
      />
    );
    const first = await readyShim();
    vi.restoreAllMocks();

    const second = connectShim();
    first.report({ type: 'error', message: 'from the old shim document' });
    first.send({ type: 'ready' });
    await settle();

    expect(onError).not.toHaveBeenCalled();
    expect(second.received).toEqual([]);
    second.send({ type: 'ready' });
    await waitFor(() =>
      expect(second.received).toEqual([renderOf(HTML, false)])
    );
  });
});

import { createSocket, type Socket } from 'node:dgram';
import { readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, join, resolve } from 'node:path';

import {
  test as base,
  expect,
  type Browser,
  type BrowserType,
  type FrameLocator,
  type LaunchOptions,
  type Locator,
  type Page,
  type PlaywrightWorkerOptions,
} from '@playwright/test';
import { z } from 'zod';

import { E2E, SANDBOX_CANARY_HOST_PATH } from '../../support/environment';

declare global {
  interface Window {
    renderSandboxCanary?: (html: string, scriptsEnabled: boolean) => void;
    sandboxCanaryErrors?: string[];
  }
}

export type BrowserName = PlaywrightWorkerOptions['browserName'];

const HOST_PAGE = `${E2E.frontend}${SANDBOX_CANARY_HOST_PATH}index.html`;
const SANDBOX_HOSTNAME = new URL(E2E.sandbox).hostname;
const SHIM_FRAME = 'iframe[src$="/v1/frame.html"]';
const ARTIFACT_FRAME = 'iframe';
/** The path of the child page that a scripted render loads once the user has clicked it. */
export const SCRIPTED_PAGE = '/v1/child.html';
/** The path of the child page that a scripts-off render, and every render before its click, loads. */
export const SCRIPTLESS_PAGE = '/v1/scriptless.html';
const MARKER = '#marker';
const NET_LOG_RESOLVE_EVENT = 'HOST_RESOLVER_MANAGER_REQUEST';
const MOZ_LOG_RESOLVE = /Resolving host \[([^\]]+)\]/g;

/** A listener on loopback that records every TCP connection and HTTP request. */
export interface Attacker {
  origin: string;
  webSocketOrigin: string;
  connections: () => number;
  requests: () => string[];
}

/** STUN servers on loopback, one UDP socket per label, that count the packets each receives. */
export interface StunListeners {
  open: (label: string) => Promise<string>;
  packets: () => Record<string, number>;
}

export const test = base.extend<{ attacker: Attacker; stun: StunListeners }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured fixture dependency list.
  attacker: async ({}, use) => {
    let connections = 0;
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      response.writeHead(200).end();
    });
    server.on('connection', () => {
      connections += 1;
    });
    await new Promise<void>((done) => server.listen(0, E2E.host, done));
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('The attacker listener has no port');
    }
    try {
      await use({
        origin: `http://${E2E.host}:${address.port}`,
        webSocketOrigin: `ws://${E2E.host}:${address.port}`,
        connections: () => connections,
        requests: () => [...requests],
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  },
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured fixture dependency list.
  stun: async ({}, use) => {
    const sockets = new Map<string, Socket>();
    const packets: Record<string, number> = {};
    try {
      await use({
        open: async (label) => {
          const socket = createSocket('udp4');
          packets[label] = 0;
          socket.on('message', () => {
            packets[label] = (packets[label] ?? 0) + 1;
          });
          await new Promise<void>((done) => socket.bind(0, E2E.host, done));
          sockets.set(label, socket);
          return `stun:${E2E.host}:${socket.address().port}`;
        },
        packets: () => ({ ...packets }),
      });
    } finally {
      await Promise.all(
        [...sockets.values()].map(
          (socket) => new Promise<void>((done) => socket.close(() => done()))
        )
      );
    }
  },
});

/** Opens the canary host on the app origin and hands `html` to the real frame component. */
export async function showArtifact(
  page: Page,
  html: string,
  scriptsEnabled: boolean
): Promise<void> {
  await page.goto(HOST_PAGE);
  await page.waitForFunction(
    () => typeof window.renderSandboxCanary === 'function'
  );
  await page.evaluate(
    ([markup, scripts]) => window.renderSandboxCanary?.(markup, scripts),
    [html, scriptsEnabled] as const
  );
}

/** Clicks the run cover, then waits for the shim to replace the scripts-off child with a scripted one. */
export async function runInteractiveContent(page: Page): Promise<void> {
  await runButton(page).click();
  await expect(childFrameElement(page)).toHaveAttribute('src', SCRIPTED_PAGE);
}

/** `showArtifact`, and for a scripted render the click that lets its scripts run. */
export async function startArtifact(
  page: Page,
  html: string,
  scriptsEnabled: boolean
): Promise<void> {
  await showArtifact(page, html, scriptsEnabled);
  if (scriptsEnabled) {
    await runInteractiveContent(page);
  }
}

/** `startArtifact`, then waits for the artifact's `#marker`, which only the written document has. */
export async function renderArtifact(
  page: Page,
  html: string,
  scriptsEnabled: boolean
): Promise<FrameLocator> {
  await startArtifact(page, html, scriptsEnabled);
  const artifact = artifactFrame(page);
  await expect(artifact.locator(MARKER)).toBeAttached();
  return artifact;
}

/** Every error the frame has relayed to the canary host so far. */
export function relayedErrors(page: Page): Promise<string[]> {
  return page.evaluate(() => [...(window.sandboxCanaryErrors ?? [])]);
}

const EN_NOTES_LOCALE = resolve(
  import.meta.dirname,
  '../../../../packages/shared/i18n/locales/en/notes.json'
);
const frameStringsSchema = z.object({
  ai: z.object({
    artifacts: z.object({
      html: z.object({
        navigatedAway: z.object({ title: z.string() }),
        runCover: z.object({ message: z.string(), run: z.string() }),
        uncontained: z.object({ title: z.string() }),
      }),
    }),
  }),
});

/**
 * The strings the frame component shows, from the app's English locale file: the locale package
 * cannot be imported here, as Playwright's loader requires an import attribute its JSON imports lack.
 */
export const FRAME_STRINGS = frameStringsSchema.parse(
  JSON.parse(readFileSync(EN_NOTES_LOCALE, 'utf8'))
).ai.artifacts.html;

export function shimFrame(page: Page): Locator {
  return page.locator(SHIM_FRAME);
}

export function runButton(page: Page): Locator {
  return page.getByRole('button', { name: FRAME_STRINGS.runCover.run });
}

/** The child `<iframe>` element inside the shim, whose `src` names the page it loaded. */
export function childFrameElement(page: Page): Locator {
  return page.frameLocator(SHIM_FRAME).locator(ARTIFACT_FRAME);
}

export function artifactFrame(page: Page): FrameLocator {
  return page.frameLocator(SHIM_FRAME).frameLocator(ARTIFACT_FRAME);
}

const netLogSchema = z.object({
  constants: z.object({ logEventTypes: z.record(z.string(), z.number()) }),
  events: z.array(
    z.object({
      type: z.number(),
      params: z.object({ host: z.string().optional() }).optional(),
    })
  ),
});

async function chromiumResolvedHosts(netLog: string): Promise<string[]> {
  const log = netLogSchema.parse(JSON.parse(await readFile(netLog, 'utf8')));
  const resolveType = log.constants.logEventTypes[NET_LOG_RESOLVE_EVENT];
  return log.events
    .filter((event) => event.type === resolveType)
    .flatMap((event) => (event.params?.host ? [event.params.host] : []))
    .map((host) => new URL(host).hostname);
}

async function firefoxResolvedHosts(mozLog: string): Promise<string[]> {
  const prefix = basename(mozLog);
  const files = (await readdir(dirname(mozLog))).filter((file) =>
    file.startsWith(prefix)
  );
  const logs = await Promise.all(
    files.map((file) => readFile(join(dirname(mozLog), file), 'utf8'))
  );
  return logs.flatMap((log) =>
    [...log.matchAll(MOZ_LOG_RESOLVE)].map(([, host]) => host ?? '')
  );
}

function resolverLogging(
  browserName: BrowserName,
  logFile: string
): LaunchOptions | null {
  switch (browserName) {
    case 'chromium':
      return { args: [`--log-net-log=${logFile}`] };
    case 'firefox':
      return {
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(
              (entry): entry is [string, string] => entry[1] !== undefined
            )
          ),
          MOZ_LOG: 'nsHostResolver:5',
          MOZ_LOG_FILE: logFile,
        },
      };
    case 'webkit':
      return null;
  }
}

/**
 * Runs `scenario` in a browser of its own that logs every host it resolves, and returns those
 * hosts once the browser has closed and flushed its log. WebKit has no such log: it gets null.
 * Throws if the log misses the sandbox host, as an empty log would pass every check.
 */
export async function hostsResolvedDuring(
  browserType: BrowserType,
  browserName: BrowserName,
  logFile: string,
  scenario: (browser: Browser) => Promise<void>
): Promise<string[] | null> {
  const logging = resolverLogging(browserName, logFile);
  const browser = await browserType.launch(logging ?? {});
  try {
    await scenario(browser);
  } finally {
    await browser.close();
  }
  if (logging === null) {
    return null;
  }
  const hosts =
    browserName === 'chromium'
      ? await chromiumResolvedHosts(logFile)
      : await firefoxResolvedHosts(logFile);
  if (!hosts.includes(SANDBOX_HOSTNAME)) {
    throw new Error(
      `The ${browserName} resolver log never shows the sandbox host ${SANDBOX_HOSTNAME}, so it cannot show a hinted one either`
    );
  }
  return hosts;
}

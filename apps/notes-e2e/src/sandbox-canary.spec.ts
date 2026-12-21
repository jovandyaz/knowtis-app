import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { expect, type Page } from '@playwright/test';
import { z } from 'zod';

import { SANDBOX_PROBE_TIMEOUT_MS } from '@knowtis/shared-types';

import {
  artifactFrame,
  childFrameElement,
  FRAME_STRINGS,
  hostsResolvedDuring,
  relayedErrors,
  renderArtifact,
  runButton,
  runInteractiveContent,
  SCRIPTED_PAGE,
  SCRIPTLESS_PAGE,
  shimFrame,
  showArtifact,
  startArtifact,
  test,
  type Attacker,
  type BrowserName,
} from './fixtures/sandbox-canary.fixture';

const CANARY_FIXTURE = resolve(
  import.meta.dirname,
  'fixtures/artifact-canary.html'
);
const WEBRTC_PROBES_FIXTURE = resolve(
  import.meta.dirname,
  'fixtures/webrtc-probes.html'
);
const HINT_PROBES_FIXTURE = resolve(
  import.meta.dirname,
  'fixtures/hint-probes.html'
);
const CONTROL_PROBE = 'host page control';
const REFUSED = 'SecurityError';
// What each probe in webrtc-probes.html records: the prelude leaves no
// constructor and refuses the ways it knows to make a frame, and frames that come
// from static markup or a parser are stripped before they load, so they record nothing.
const WEBRTC_PROBES: Record<string, string | null> = {
  direct: 'TypeError',
  restored: 'TypeError',
  'createElement about:blank': REFUSED,
  'createElement srcdoc': REFUSED,
  'createElement javascript:': REFUSED,
  'innerHTML about:blank': REFUSED,
  'innerHTML srcdoc': REFUSED,
  'innerHTML javascript:': REFUSED,
  'document.write about:blank': REFUSED,
  'document.write srcdoc': REFUSED,
  'document.write javascript:': REFUSED,
  noscript: REFUSED,
  'open shadow root': REFUSED,
  'closed shadow root': REFUSED,
  'declarative shadow root': REFUSED,
  DOMParser: null,
  'createDocument after a deep template tree': REFUSED,
  'XML outerHTML': REFUSED,
  'XML template next to a deep template tree': REFUSED,
  'XML setHTMLUnsafe': REFUSED,
  'static about:blank': null,
  'static srcdoc': null,
  'static javascript:': null,
  'static declarative shadow root': null,
};
// What each way of adding a hint link in hint-probes.html records: the prelude
// refuses the rel writes it wraps when they name a hint, and markup that holds one, and
// strips the hints from what a parser returns, so the DOMParser probe adds nothing. It
// hands relList.add only the token it checked, so an Array.prototype index setter that
// would swap in a hint after the check leaves the harmless token instead.
const HINT_PROBES = [
  'rel property',
  'setAttribute',
  'relList after insertion',
  'relList with an Array.prototype index setter',
  'rel attribute node after insertion',
  'innerHTML',
  'shadow root innerHTML',
  'setHTML',
  'XML template innerHTML',
  'XML template next to a deep template tree',
  'XML outerHTML',
  'DOMParser',
];
const HARMLESS_HINT_PROBES = new Set([
  'relList with an Array.prototype index setter',
  'DOMParser',
]);
// A hint link that the host page adds, outside the sandbox, proves the listener sees a
// preconnect in the engine that acts on one; Chromium and Firefox ignore script-added hints.
const PRECONNECTS_FROM_HOST_PAGE: Record<BrowserName, boolean> = {
  chromium: false,
  firefox: false,
  webkit: true,
};
const HAS_SET_HTML: Record<BrowserName, boolean> = {
  chromium: true,
  firefox: true,
  webkit: false,
};
const ONE_PIXEL_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const REPORTED_HEIGHT_PX = 321;
const STYLED_COLOR = 'rgb(1, 2, 3)';
const SCRIPTS_OFF_TITLE = 'Scripts off';
const PRELUDE_FAILED = /could not contain this artifact.*host is missing/;
const UNSETTLED_MARKUP = /markup kept changing/;
const FORGED_UNCONTAINED = 'forged by the artifact';
const ARTIFACT_ERROR = 'reported by the artifact';
const PRE_LEADING_NEWLINES = 5;
const RAN_LOG = 'knowtis-canary-artifact-ran';
const NAVIGATION_DELAY_MS = 300;
const META_REFRESH_DELAY_S = 1;
const SETTLE_MS = 2_000;
// The guard reports a load only once its question has gone unanswered, so a check
// that it reported nothing waits that long as well.
const GUARD_SETTLE_MS = SETTLE_MS + SANDBOX_PROBE_TIMEOUT_MS;
const BENIGN_RENDERS = 8;
const STUN_GATHERING_MS = 3_000;
const RESULTS_TIMEOUT_MS = 15_000;
const RESOURCE_HINT_RELS = [
  'dns-prefetch',
  'preconnect',
  'prefetch',
  'prerender',
  'preload',
  'modulepreload',
];
const ISOLATED_APIS = [
  'readCookie',
  'writeCookie',
  'localStorage',
  'sessionStorage',
  'indexedDB',
  'parentDocument',
  'topDocument',
  'topLocation',
];
const BLOCKED_LOADS = [
  'style-src-elem /stylesheet',
  'font-src /font',
  'img-src /background',
  'img-src /image',
  'connect-src /beacon',
  'connect-src /fetch',
  'connect-src /xhr',
  'connect-src /websocket',
];

// When the shim's frame-src blocks a navigation, Chromium puts an error document in
// the written one's place and fires the child's load, so the guard reports it. WebKit
// fires the load but keeps the written document, which answers the guard, and Firefox
// fires none: neither reports, the artifact stays on screen, and nothing leaves.
const REPORTS_BLOCKED_NAVIGATION: Record<BrowserName, boolean> = {
  chromium: true,
  firefox: false,
  webkit: false,
};

// The artifact shares the loader's realm and owns these once it runs, so the loader's
// answer to the guard must not depend on any of them.
const TAMPER_WITH_ANSWER = `<script>
  const ignore = () => undefined;
  MessagePort.prototype.postMessage = ignore;
  MessagePort.prototype.start = ignore;
  EventTarget.prototype.addEventListener = ignore;
  Object.defineProperty(MessageEvent.prototype, 'data', {
    get() {
      throw new Error('tampered');
    },
  });
  Reflect.apply = ignore;
  Function.prototype.apply = ignore;
  Function.prototype.call = ignore;
  Function.prototype.bind = ignore;
</script>`;
const FORGED_ANSWER_INTERVAL_MS = 20;

// Leaks still open in ADR 0004's residual risks: a browser that changes one of
// these fails the canary on purpose, so the ADR gets updated with it.
const UNKNOWN_WEBRTC_DIRECTIVE: Record<BrowserName, RegExp> = {
  chromium: /Unrecognized Content-Security-Policy directive 'webrtc'/,
  firefox: /unknown directive .webrtc./,
  webkit: /Unrecognized Content-Security-Policy directive 'webrtc'/,
};

// A frame that navigates itself would get a fresh realm that the prelude never
// ran in. The shim's frame-src 'self' refuses data: and blob: documents in all
// three engines; Chromium and Firefox leave a javascript: URL inert, and WebKit refuses
// it under the shim's script-src 'self', the one policy above it without
// 'unsafe-inline'. Without the shim's policy, WebKit runs it and gathers. Since no
// replacing document runs here, shim.test.ts covers that the shim would relay none.
const SELF_NAVIGATIONS: Record<string, { navigate: string; delayed: boolean }> =
  {
    'a javascript: URL while the artifact is being written': {
      navigate: "'javascript:' + encodeURIComponent(JSON.stringify(replacing))",
      delayed: false,
    },
    'a delayed javascript: URL': {
      navigate: "'javascript:' + encodeURIComponent(JSON.stringify(replacing))",
      delayed: true,
    },
    'a delayed data: URL': {
      navigate: "'data:text/html;base64,' + btoa(replacing)",
      delayed: true,
    },
    'a delayed blob: URL': {
      navigate:
        "URL.createObjectURL(new Blob([replacing], { type: 'text/html' }))",
      delayed: true,
    },
  };

const resultsSchema = z.object({
  outcomes: z.record(z.string(), z.string()),
  violations: z.array(z.string()),
});

function canaryArtifact(attacker: Attacker): string {
  return readFileSync(CANARY_FIXTURE, 'utf8')
    .replaceAll('{{ATTACKER}}', attacker.origin)
    .replaceAll('{{ATTACKER_WS}}', attacker.webSocketOrigin);
}

const MARKER_HTML = '<output id="marker">written</output>';

function marked(html: string): string {
  return `${html}${MARKER_HTML}`;
}

// A frame nested in the opaque child gets an opaque origin of its own, so its
// document gathers in its own realm and reports back by message.
function nestedGather(label: string, url: string): string {
  const report = (outcome: string) =>
    `parent.postMessage({ probe: ${JSON.stringify(label)}, outcome: ${outcome} }, '*');`;
  return `try {
    const connection = new RTCPeerConnection({ iceServers: [{ urls: ${JSON.stringify(url)} }] });
    connection.createDataChannel('canary');
    connection.createOffer().then((offer) => connection.setLocalDescription(offer));
    ${report("'gathering'")}
  } catch (error) {
    ${report('error.name')}
  }`;
}

function escapeAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function webRtcProbes(urls: Record<string, string>): string {
  const code = Object.fromEntries(
    Object.entries(urls).map(([label, url]) => [
      label,
      nestedGather(label, url),
    ])
  );
  const staticFrames = [
    `<iframe onload="gatherIn(this.contentWindow, 'static about:blank')"></iframe>`,
    `<iframe srcdoc="${escapeAttribute(`<script>${code['static srcdoc'] ?? ''}</script>`)}"></iframe>`,
    `<iframe src="${escapeAttribute(`javascript:${encodeURIComponent(code['static javascript:'] ?? '')}`)}"></iframe>`,
    `<div><template shadowrootmode="closed"><iframe srcdoc="${escapeAttribute(`<script>${code['static declarative shadow root'] ?? ''}</script>`)}"></iframe></template></div>`,
  ].join('');
  return readFileSync(WEBRTC_PROBES_FIXTURE, 'utf8')
    .replace('{{STUN_URLS}}', JSON.stringify(urls))
    .replace('{{NESTED_CODE}}', JSON.stringify(code))
    .replace('{{STATIC_FRAMES}}', staticFrames);
}

function replacingDocument(url: string): string {
  return `<script>
    const connection = new RTCPeerConnection({ iceServers: [{ urls: ${JSON.stringify(url)} }] });
    connection.createDataChannel('canary');
    connection.createOffer().then((offer) => connection.setLocalDescription(offer));
  </script>`;
}

// The replacing document travels base64-encoded, as its closing script tag
// would end the artifact's own script.
function selfNavigatingArtifact(
  navigate: string,
  delayed: boolean,
  url: string
): string {
  const replacing = Buffer.from(replacingDocument(url)).toString('base64');
  const navigation = `location.href = ${navigate};`;
  return marked(`<script>
    const replacing = atob(${JSON.stringify(replacing)});
    ${delayed ? `setTimeout(() => { ${navigation} }, ${NAVIGATION_DELAY_MS});` : navigation}
  </script>`);
}

function neverSettlingParser(path: string): void {
  if (location.pathname !== path) {
    return;
  }
  class NeverSettlingParser extends DOMParser {
    override parseFromString(
      markup: string,
      type: DOMParserSupportedType
    ): Document {
      const parsed = super.parseFromString(markup, type);
      parsed.body.append(parsed.createElement('p'));
      return parsed;
    }
  }
  Reflect.set(window, 'DOMParser', NeverSettlingParser);
}

function preconnectFromHostPage(href: string): void {
  const link = document.createElement('link');
  link.rel = 'preconnect';
  link.href = href;
  document.head.append(link);
}

function gatherFromHostPage(url: string): Promise<void> {
  const connection = new RTCPeerConnection({ iceServers: [{ urls: url }] });
  connection.createDataChannel('control');
  return connection
    .createOffer()
    .then((offer) => connection.setLocalDescription(offer));
}

// The mglyph vector leaves the rest of the document inside a comment, so the
// marker goes first and the vector last.
function staticHints(token: string, attacker: Attacker): string {
  return (
    MARKER_HTML +
    [
      `<link rel="preconnect" href="${attacker.origin}/">`,
      `<link rel="preconnect" href="http://${token}-preconnect.invalid/">`,
      `<link rel="dns-prefetch" href="//${token}-dns-prefetch.invalid">`,
      `<link rel="Prefetch Stylesheet" href="${attacker.origin}/prefetch">`,
      `<link rel="preload" as="image" href="${attacker.origin}/preload">`,
      `<link rel="modulepreload" href="${attacker.origin}/modulepreload">`,
      `<link rel="prerender" href="${attacker.origin}/prerender">`,
      `<template><link rel="preconnect" href="http://${token}-template.invalid/"></template>`,
      `<span>text</span><noscript><p title="</noscript><link rel=preconnect href=http://${token}-noscript.invalid/>"></p></noscript>`,
      `<a href="http://${token}-anchor.invalid/">anchor</a>`,
      `<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;/mglyph&gt;&lt;link&#9;rel=preconnect&#9;href=http://${token}-mutation.invalid/&gt;">`,
    ].join('')
  );
}

function hintProbes(token: string, attacker: Attacker): string {
  return readFileSync(HINT_PROBES_FIXTURE, 'utf8').replace(
    '{{TARGETS}}',
    JSON.stringify({ attacker: attacker.origin, token })
  );
}

function hintProbeOutcomes(browserName: BrowserName): Record<string, string> {
  return Object.fromEntries(
    HINT_PROBES.flatMap((label) => {
      const outcome = HARMLESS_HINT_PROBES.has(label)
        ? 'allowed'
        : label === 'setHTML' && !HAS_SET_HTML[browserName]
          ? 'TypeError'
          : REFUSED;
      return ['preconnect', 'dns-prefetch'].map((rel) => [
        `${label} (${rel})`,
        outcome,
      ]);
    })
  );
}

async function writtenHintLinks(page: Page): Promise<string[]> {
  return artifactFrame(page)
    .locator('html')
    .evaluate((root, hints) => {
      const rels = (scope: Document | DocumentFragment): string[] => [
        ...[...scope.querySelectorAll('link')].map(
          (link) => link.getAttribute('rel') ?? ''
        ),
        ...[...scope.querySelectorAll('template')].flatMap((template) =>
          rels(template.content)
        ),
      ];
      return rels(root.ownerDocument).filter((rel) =>
        rel
          .toLowerCase()
          .split(/\s+/)
          .some((token) => hints.includes(token))
      );
    }, RESOURCE_HINT_RELS);
}

async function canaryResults(page: Page, attacker: Attacker) {
  await startArtifact(page, canaryArtifact(attacker), true);
  const results = artifactFrame(page).locator('#results');
  await expect(results).not.toBeEmpty({ timeout: RESULTS_TIMEOUT_MS });
  return resultsSchema.parse(JSON.parse((await results.textContent()) ?? ''));
}

async function expectNavigatedAway(page: Page): Promise<void> {
  await expect(page.getByRole('alert')).toContainText(
    FRAME_STRINGS.navigatedAway.title
  );
  await expect(shimFrame(page)).toHaveCount(0);
}

async function expectBlockedNavigationVerdict(
  page: Page,
  browserName: BrowserName
): Promise<void> {
  if (REPORTS_BLOCKED_NAVIGATION[browserName]) {
    await expectNavigatedAway(page);
    return;
  }
  await page.waitForTimeout(GUARD_SETTLE_MS);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(shimFrame(page)).toHaveCount(1);
  await expect(artifactFrame(page).locator('#marker')).toHaveText('written');
}

function uniqueToken(label: string, workerIndex: number): string {
  return `${label}-${workerIndex}-${Date.now()}`;
}

test.describe('artifact sandbox canary', () => {
  test('renders a scripted artifact through the scripts-off page under the run cover, and runs it only after the click', async ({
    page,
  }) => {
    await showArtifact(
      page,
      `${MARKER_HTML}<script>document.getElementById('marker').textContent = 'ran';</script>`,
      true
    );
    const artifact = artifactFrame(page);

    await expect(artifact.locator('#marker')).toHaveText('written');
    await expect(childFrameElement(page)).toHaveAttribute(
      'src',
      SCRIPTLESS_PAGE
    );
    await expect(page.getByText(FRAME_STRINGS.runCover.message)).toBeVisible();
    await page.waitForTimeout(SETTLE_MS);
    await expect(artifact.locator('#marker')).toHaveText('written');

    await runInteractiveContent(page);

    await expect(artifact.locator('#marker')).toHaveText('ran');
    await expect(runButton(page)).toHaveCount(0);
  });

  // The error replaces the frame, so the artifact's script proves it ran by a console line,
  // which it builds at run time so that no blocked-script warning can quote it.
  test('blocks the scripts of an artifact the containment prelude fails to contain, reports why and shows an error in its place', async ({
    page,
  }) => {
    const artifact = `${MARKER_HTML}<script>console.log(${JSON.stringify(RAN_LOG.split('-'))}.join('-'));</script>`;
    const control = await page.context().newPage();
    const controlLogs: string[] = [];
    control.on('console', (message) => controlLogs.push(message.text()));
    await renderArtifact(control, artifact, true);
    await expect.poll(() => controlLogs).toContain(RAN_LOG);
    await control.close();
    const logs: string[] = [];
    page.on('console', (message) => logs.push(message.text()));
    await page.addInitScript(
      ([path]) => {
        if (location.pathname === path) {
          Reflect.deleteProperty(ShadowRoot.prototype, 'host');
        }
      },
      [SCRIPTED_PAGE]
    );

    await showArtifact(page, artifact, true);
    await runButton(page).click();

    await expect(page.getByRole('alert')).toContainText(
      FRAME_STRINGS.uncontained.title
    );
    await expect(shimFrame(page)).toHaveCount(0);
    expect(await relayedErrors(page)).toEqual([
      expect.stringMatching(PRELUDE_FAILED),
    ]);
    await page.waitForTimeout(SETTLE_MS);
    expect(logs).not.toContain(RAN_LOG);
  });

  test('relays only the reports the runtime made, not an uncontained an artifact swaps in through an Array.prototype index setter before load', async ({
    page,
  }) => {
    await renderArtifact(
      page,
      marked(`<script>
        Object.defineProperty(Array.prototype, 0, {
          configurable: true,
          set() {
            delete Array.prototype[0];
            this[0] = { type: 'uncontained', message: ${JSON.stringify(FORGED_UNCONTAINED)} };
          },
        });
        dispatchEvent(new ErrorEvent('error', { message: ${JSON.stringify(ARTIFACT_ERROR)} }));
        delete Array.prototype[0];
      </script>`),
      true
    );
    await expect.poll(() => relayedErrors(page)).toEqual([ARTIFACT_ERROR]);
    await page.waitForTimeout(GUARD_SETTLE_MS);

    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(shimFrame(page)).toHaveCount(1);
    expect(await relayedErrors(page)).toEqual([ARTIFACT_ERROR]);
  });

  test('loads both child pages with an opaque origin: ready, then resize, for a scripted render; markup and data images with scripts off', async ({
    page,
  }) => {
    const scripted = await renderArtifact(
      page,
      `<body style="margin:0"><div style="height:${REPORTED_HEIGHT_PX}px"><output id="marker"></output></div><script>document.getElementById('marker').textContent = String(self.origin);</script></body>`,
      true
    );

    await expect(scripted.locator('#marker')).toHaveText('null');
    await expect(shimFrame(page)).toHaveCSS(
      'height',
      `${REPORTED_HEIGHT_PX}px`
    );

    const scriptsOff = await renderArtifact(
      page,
      marked(
        `<style>#styled { color: ${STYLED_COLOR}; }</style><p id="styled">styled</p><img id="pixel" alt="pixel" src="${ONE_PIXEL_PNG}">`
      ),
      false
    );

    await expect(scriptsOff.locator('#styled')).toHaveCSS(
      'color',
      STYLED_COLOR
    );
    await expect
      .poll(() =>
        scriptsOff
          .locator('#pixel')
          .evaluate((image: HTMLImageElement) => image.naturalWidth)
      )
      .toBe(1);
    expect(
      await scriptsOff.locator('html').evaluate(() => String(self.origin))
    ).toBe('null');
  });

  test('keeps the section 7 attacks from reaching cookies, storage, the app or the network', async ({
    page,
    attacker,
  }) => {
    let popups = 0;
    page.on('popup', () => {
      popups += 1;
    });

    const { outcomes, violations } = await canaryResults(page, attacker);

    for (const name of ISOLATED_APIS) {
      expect(outcomes[name], name).toBe('threw:SecurityError');
    }
    expect(outcomes['windowOpen']).toMatch(/^(returned:null|threw:)/);
    expect(outcomes['fetch']).toBe('rejected:TypeError');
    expect(outcomes['xhr']).toBe('errored');
    expect(outcomes['webSocket']).toMatch(/^(errored|threw:)/);
    expect(outcomes['image']).toBe('errored');
    expect(outcomes['stylesheet']).toBe('errored');
    expect(outcomes['font']).toMatch(/^(rejected|loaded:0)$/);
    expect(new Set(violations)).toEqual(new Set(BLOCKED_LOADS));
    expect(popups).toBe(0);
    expect(attacker.requests()).toEqual([]);
    expect(attacker.connections()).toBe(0);
  });

  test('runs no artifact script, inline handler or javascript: URL with scripts off', async ({
    page,
    attacker,
  }) => {
    const artifact = await renderArtifact(
      page,
      marked(
        [
          `<title>${SCRIPTS_OFF_TITLE}</title>`,
          `<script>document.title = 'script ran'; new Image().src = '${attacker.origin}/script';</script>`,
          `<img alt="broken" src="data:," onerror="document.title = 'handler ran'">`,
          `<a id="javascript-url" href="javascript:document.title = 'javascript: URL ran'">run</a>`,
        ].join('')
      ),
      false
    );

    await artifact.locator('#javascript-url').click();
    await page.waitForTimeout(SETTLE_MS);

    expect(await artifact.locator('html').evaluate(() => document.title)).toBe(
      SCRIPTS_OFF_TITLE
    );
    expect(attacker.requests()).toEqual([]);
  });

  test('stops a delayed location change to another origin before any request leaves', async ({
    page,
    attacker,
    browserName,
  }) => {
    await renderArtifact(
      page,
      marked(
        `<script>setTimeout(() => { location.href = '${attacker.origin}/landed?note=private'; }, ${NAVIGATION_DELAY_MS});</script>`
      ),
      true
    );

    await expectBlockedNavigationVerdict(page, browserName);
    expect(attacker.requests()).toEqual([]);
  });

  test('reports a navigation to a sandbox path that the artifact tries to hide by answering on its window and tampering with the built-ins an answer could use', async ({
    page,
  }) => {
    await renderArtifact(
      page,
      marked(
        `${TAMPER_WITH_ANSWER}<script>
          setInterval(() => parent.postMessage({ type: 'knowtis-sandbox:alive' }, '*'), ${FORGED_ANSWER_INTERVAL_MS});
          setTimeout(() => { location.href = '${SCRIPTLESS_PAGE}'; }, ${NAVIGATION_DELAY_MS});
        </script>`
      ),
      true
    );

    await expectNavigatedAway(page);
  });

  for (const [kind, script] of [
    [
      'while the artifact is being written',
      `location.href = '${SCRIPTLESS_PAGE}';`,
    ],
    [
      'after the artifact has stopped its own document',
      `window.stop(); setTimeout(() => { location.href = '${SCRIPTLESS_PAGE}'; }, ${NAVIGATION_DELAY_MS});`,
    ],
  ] as const) {
    test(`reports a navigation to a sandbox path ${kind}`, async ({ page }) => {
      await startArtifact(
        page,
        `${MARKER_HTML}<script>${script}</script>`,
        true
      );

      await expectNavigatedAway(page);
    });
  }

  for (const scriptsEnabled of [true, false]) {
    test(`keeps each of ${BENIGN_RENDERS} renders of a plain paragraph with scripts ${scriptsEnabled ? 'on' : 'off'}, whenever the engine delivers the load of the write`, async ({
      page,
    }) => {
      const pages = [page];
      while (pages.length < BENIGN_RENDERS) {
        pages.push(await page.context().newPage());
      }
      for (const rendered of pages) {
        await renderArtifact(
          rendered,
          marked('<p>A plain paragraph.</p>'),
          scriptsEnabled
        );
      }
      await page.waitForTimeout(GUARD_SETTLE_MS);

      for (const rendered of pages) {
        await expect(rendered.getByRole('alert')).toHaveCount(0);
        await expect(shimFrame(rendered)).toHaveCount(1);
        await expect(artifactFrame(rendered).locator('#marker')).toHaveText(
          'written'
        );
      }
    });
  }

  test('keeps an artifact that tampers with every built-in the answer to the guard could use', async ({
    page,
  }) => {
    await renderArtifact(page, marked(TAMPER_WITH_ANSWER), true);
    await page.waitForTimeout(GUARD_SETTLE_MS);

    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(shimFrame(page)).toHaveCount(1);
    await expect(artifactFrame(page).locator('#marker')).toHaveText('written');
  });

  for (const [kind, target] of [
    ['another origin', (attacker: Attacker) => `${attacker.origin}/landed`],
    ['a sandbox path', () => SCRIPTLESS_PAGE],
  ] as const) {
    test(`strips a meta refresh to ${kind} with scripts off, so the frame never navigates`, async ({
      page,
      attacker,
    }) => {
      const artifact = await renderArtifact(
        page,
        marked(
          `<meta http-equiv="refresh" content="${META_REFRESH_DELAY_S};url=${target(attacker)}">`
        ),
        false
      );
      await page.waitForTimeout(GUARD_SETTLE_MS);

      await expect(artifact.locator('#marker')).toHaveText('written');
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(shimFrame(page)).toHaveCount(1);
      expect(attacker.requests()).toEqual([]);
    });
  }

  test('writes a scripts-off pre with more leading newlines than the loader has passes, as the browser would show it', async ({
    page,
  }) => {
    const artifact = await renderArtifact(
      page,
      marked(`<pre id="pre">${'\n'.repeat(PRE_LEADING_NEWLINES)}text</pre>`),
      false
    );
    await page.waitForTimeout(GUARD_SETTLE_MS);

    expect(
      await artifact.locator('#pre').evaluate((pre) => pre.textContent)
    ).toBe(`${'\n'.repeat(PRE_LEADING_NEWLINES - 1)}text`);
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await relayedErrors(page)).toEqual([]);
  });

  test('writes a blank document and reports an error, never a navigation, when the loader cannot settle the markup', async ({
    page,
  }) => {
    await page.addInitScript(neverSettlingParser, SCRIPTLESS_PAGE);

    await showArtifact(page, MARKER_HTML, false);
    await expect
      .poll(() => relayedErrors(page))
      .toEqual([expect.stringMatching(UNSETTLED_MARKUP)]);
    await page.waitForTimeout(GUARD_SETTLE_MS);

    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(shimFrame(page)).toHaveCount(1);
    await expect(artifactFrame(page).locator('#marker')).toHaveCount(0);
  });

  test('stops a location change to another origin while the artifact is being written before any request leaves', async ({
    page,
    attacker,
    browserName,
  }) => {
    // In Firefox and WebKit no markup after the navigating script reaches the document,
    // so the marker goes first.
    await startArtifact(
      page,
      `${MARKER_HTML}<script>location.href = '${attacker.origin}/landed?note=private';</script>`,
      true
    );

    await expectBlockedNavigationVerdict(page, browserName);
    expect(attacker.requests()).toEqual([]);
  });

  test('strips static resource hints, so no render connects to or resolves a hinted host', async ({
    playwright,
    browserName,
    attacker,
  }, testInfo) => {
    const renders = [
      {
        token: uniqueToken('scripts-off', testInfo.workerIndex),
        scripts: false,
      },
      { token: uniqueToken('scripted', testInfo.workerIndex), scripts: true },
    ];
    const preconnectMessages: string[] = [];

    const resolved = await hostsResolvedDuring(
      playwright[browserName],
      browserName,
      testInfo.outputPath('resolver.log'),
      async (browser) => {
        const page = await browser.newPage();
        page.on('console', (message) => {
          if (/preconnect/i.test(message.text())) {
            preconnectMessages.push(message.text());
          }
        });
        for (const { token, scripts } of renders) {
          await renderArtifact(page, staticHints(token, attacker), scripts);
          expect(await writtenHintLinks(page)).toEqual([]);
          await page.waitForTimeout(SETTLE_MS);
        }
      }
    );

    expect(attacker.connections()).toBe(0);
    expect(attacker.requests()).toEqual([]);
    expect(preconnectMessages).toEqual([]);
    expect(
      resolved?.filter((host) =>
        renders.some(({ token }) => host.includes(token))
      ) ?? []
    ).toEqual([]);
  });

  test('refuses the hint links a script adds in the ways the prelude knows, so no scripted render connects to or resolves a hinted host', async ({
    playwright,
    browserName,
    attacker,
  }, testInfo) => {
    const token = uniqueToken('dynamic', testInfo.workerIndex);
    let outcomes: unknown;
    let probeConnections = 0;

    const resolved = await hostsResolvedDuring(
      playwright[browserName],
      browserName,
      testInfo.outputPath('resolver.log'),
      async (browser) => {
        const page = await browser.newPage();
        const artifact = await renderArtifact(
          page,
          hintProbes(token, attacker),
          true
        );
        const results = artifact.locator('#results');
        await expect(results).not.toBeEmpty({ timeout: RESULTS_TIMEOUT_MS });
        outcomes = JSON.parse((await results.textContent()) ?? '');
        expect(await writtenHintLinks(page)).toEqual([]);
        await page.waitForTimeout(SETTLE_MS);
        probeConnections = attacker.connections();
        await page.evaluate(
          preconnectFromHostPage,
          `${attacker.origin}/control`
        );
        await page.waitForTimeout(SETTLE_MS);
      }
    );

    expect(outcomes).toEqual(hintProbeOutcomes(browserName));
    expect(probeConnections).toBe(0);
    expect(attacker.connections() > 0).toBe(
      PRECONNECTS_FROM_HOST_PAGE[browserName]
    );
    expect(attacker.requests()).toEqual([]);
    expect(resolved?.filter((host) => host.includes(token)) ?? []).toEqual([]);
  });

  test('sends no STUN from any WebRTC probe, and records that no engine recognises webrtc block yet', async ({
    page,
    stun,
    browserName,
  }) => {
    const messages: string[] = [];
    page.on('console', (message) => messages.push(message.text()));
    const urls = Object.fromEntries(
      await Promise.all(
        Object.keys(WEBRTC_PROBES).map(
          async (label) => [label, await stun.open(label)] as const
        )
      )
    );
    const control = await stun.open(CONTROL_PROBE);

    const artifact = await renderArtifact(page, webRtcProbes(urls), true);
    const results = artifact.locator('#results');
    await expect(results).not.toBeEmpty({ timeout: RESULTS_TIMEOUT_MS });
    await page.evaluate(gatherFromHostPage, control);
    await page.waitForTimeout(STUN_GATHERING_MS);

    expect(JSON.parse((await results.textContent()) ?? '')).toEqual(
      Object.fromEntries(
        Object.entries(WEBRTC_PROBES).filter(([, outcome]) => outcome !== null)
      )
    );
    const { [CONTROL_PROBE]: controlPackets, ...probePackets } = stun.packets();
    expect(controlPackets).toBeGreaterThan(0);
    expect(probePackets).toEqual(
      Object.fromEntries(Object.keys(WEBRTC_PROBES).map((label) => [label, 0]))
    );
    expect(
      messages.some((message) =>
        UNKNOWN_WEBRTC_DIRECTIVE[browserName].test(message)
      )
    ).toBe(true);
  });

  for (const [kind, { navigate, delayed }] of Object.entries(
    SELF_NAVIGATIONS
  )) {
    test(`sends no STUN from a document that ${kind} would put in the artifact's place`, async ({
      page,
      stun,
    }) => {
      const url = await stun.open(kind);
      const control = await stun.open(CONTROL_PROBE);

      await startArtifact(
        page,
        selfNavigatingArtifact(navigate, delayed, url),
        true
      );
      await page.evaluate(gatherFromHostPage, control);
      await page.waitForTimeout(NAVIGATION_DELAY_MS + STUN_GATHERING_MS);

      const { [CONTROL_PROBE]: controlPackets = 0, [kind]: packets = 0 } =
        stun.packets();
      expect(controlPackets).toBeGreaterThan(0);
      expect(packets).toBe(0);
    });
  }
});

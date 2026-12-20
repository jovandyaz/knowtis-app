import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { childDocumentMessage, writtenMessage } from './bridge-protocol';

const NONCE = '0123456789abcdef0123456789abcdef';
const ARTIFACT =
  '<!doctype html><html><head><title>Artifact</title></head><body><p>Artifact</p><script>window.artifactRan = true;</script></body></html>';
const SUPPRESSING_ARTIFACT = `<p>Artifact</p><script>
  window.artifactRan = true;
  window.setTimeout = () => 0;
  window.addEventListener('load', (event) => event.stopImmediatePropagation(), true);
  window.addEventListener = () => undefined;
</script>`;

const PAGES = ['child.html', 'scriptless.html'].map((name) => ({
  name,
  html: readFileSync(
    resolve(import.meta.dirname, '../public/v1', name),
    'utf8'
  ),
}));

let frame: HTMLIFrameElement;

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

function deliver(
  data: unknown,
  source: MessageEventSource | null = childWindow().parent
): void {
  childWindow().dispatchEvent(new MessageEvent('message', { data, source }));
}

function documentMessage(html: string): unknown {
  return childDocumentMessage(html, NONCE);
}

function expectLoaderStillShown(): void {
  expect(childDocument().body.children).toHaveLength(0);
  expect(Reflect.get(childWindow(), 'artifactRan')).toBeUndefined();
}

function expectArtifactShown(): void {
  expect(childDocument().title).toBe('Artifact');
  expect(childDocument().body.querySelector('p')?.textContent).toBe('Artifact');
  expect(Reflect.get(childWindow(), 'artifactRan')).toBe(true);
}

describe.each(PAGES)('$name loader', ({ html }) => {
  beforeEach(() => {
    frame = document.createElement('iframe');
    document.body.append(frame);
    const loader = childDocument();
    loader.open();
    loader.write(html);
    loader.close();
  });

  afterEach(() => {
    frame.remove();
    vi.restoreAllMocks();
  });

  it('writes the artifact from a document message sent by its parent', () => {
    deliver(documentMessage(ARTIFACT));

    expectArtifactShown();
  });

  it.each<[string, unknown]>([
    ['a string', ARTIFACT],
    ['null', null],
    [
      'another type',
      { ...childDocumentMessage(ARTIFACT, NONCE), type: 'render' },
    ],
    [
      'another version',
      { ...childDocumentMessage(ARTIFACT, NONCE), version: 2 },
    ],
    [
      'a non-string html',
      { ...childDocumentMessage(ARTIFACT, NONCE), html: 42 },
    ],
    [
      'no nonce',
      { type: 'knowtis-sandbox:document', version: 1, html: ARTIFACT },
    ],
    [
      'a non-string nonce',
      { ...childDocumentMessage(ARTIFACT, NONCE), nonce: 7 },
    ],
  ])(
    'ignores %s from its parent, then still accepts a document message',
    (_case, data) => {
      deliver(data);
      expectLoaderStillShown();

      deliver(documentMessage(ARTIFACT));
      expectArtifactShown();
    }
  );

  it.each<[string, () => MessageEventSource | null]>([
    ['its own window', childWindow],
    ['no window', () => null],
  ])(
    'ignores a document message from %s, then still accepts one from its parent',
    (_case, source) => {
      deliver(documentMessage(ARTIFACT), source());
      expectLoaderStillShown();

      deliver(documentMessage(ARTIFACT));
      expectArtifactShown();
    }
  );

  it('writes only the first document message', () => {
    deliver(documentMessage(ARTIFACT));
    deliver(
      childDocumentMessage('<title>Second</title><p>Second</p>', 'f'.repeat(32))
    );

    expectArtifactShown();
  });

  it('confirms the nonce to its parent once the written artifact has loaded, and never writes the nonce into it', async () => {
    const toShim = vi.spyOn(childWindow().parent, 'postMessage');

    deliver(documentMessage(ARTIFACT));

    await vi.waitFor(() =>
      expect(toShim.mock.calls).toEqual([[writtenMessage(NONCE), '*']])
    );
    expect(childDocument().documentElement.outerHTML).not.toContain(NONCE);
  });

  it('still confirms when the artifact replaces setTimeout and addEventListener and stops every later load listener', async () => {
    const toShim = vi.spyOn(childWindow().parent, 'postMessage');

    deliver(documentMessage(SUPPRESSING_ARTIFACT));

    await vi.waitFor(() =>
      expect(toShim.mock.calls).toEqual([[writtenMessage(NONCE), '*']])
    );
  });
});

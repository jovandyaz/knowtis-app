import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { childDocumentMessage } from './bridge-protocol';

const CHILD_HTML = readFileSync(
  resolve(import.meta.dirname, '../public/v1/child.html'),
  'utf8'
);
const ARTIFACT =
  '<!doctype html><html><head><title>Artifact</title></head><body><p>Artifact</p><script>window.artifactRan = true;</script></body></html>';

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

function expectLoaderStillShown(): void {
  expect(childDocument().body.children).toHaveLength(0);
  expect(Reflect.get(childWindow(), 'artifactRan')).toBeUndefined();
}

function expectArtifactShown(): void {
  expect(childDocument().title).toBe('Artifact');
  expect(childDocument().body.querySelector('p')?.textContent).toBe('Artifact');
  expect(Reflect.get(childWindow(), 'artifactRan')).toBe(true);
}

beforeEach(() => {
  frame = document.createElement('iframe');
  document.body.append(frame);
  const loader = childDocument();
  loader.open();
  loader.write(CHILD_HTML);
  loader.close();
});

afterEach(() => {
  frame.remove();
});

describe('child.html loader', () => {
  it('writes the artifact from a document message sent by its parent, and runs its scripts', () => {
    deliver(childDocumentMessage(ARTIFACT));

    expectArtifactShown();
  });

  it.each<[string, unknown]>([
    ['a string', ARTIFACT],
    ['null', null],
    ['another type', { ...childDocumentMessage(ARTIFACT), type: 'render' }],
    ['another version', { ...childDocumentMessage(ARTIFACT), version: 2 }],
    ['a non-string html', { ...childDocumentMessage(ARTIFACT), html: 42 }],
    ['no html', { type: 'knowtis-sandbox:document', version: 1 }],
  ])(
    'ignores %s from its parent, then still accepts a document message',
    (_case, data) => {
      deliver(data);
      expectLoaderStillShown();

      deliver(childDocumentMessage(ARTIFACT));
      expectArtifactShown();
    }
  );

  it.each<[string, () => MessageEventSource | null]>([
    ['its own window', childWindow],
    ['no window', () => null],
  ])(
    'ignores a document message from %s, then still accepts one from its parent',
    (_case, source) => {
      deliver(childDocumentMessage(ARTIFACT), source());
      expectLoaderStillShown();

      deliver(childDocumentMessage(ARTIFACT));
      expectArtifactShown();
    }
  );

  it('writes only the first document message', () => {
    deliver(childDocumentMessage(ARTIFACT));
    deliver(childDocumentMessage('<title>Second</title><p>Second</p>'));

    expectArtifactShown();
  });
});

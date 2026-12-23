import { createHash } from 'node:crypto';

import { err, ok, type Result } from 'neverthrow';
import {
  defaultTreeAdapter,
  ErrorCodes,
  parse,
  type DefaultTreeAdapterMap,
  type DefaultTreeAdapterTypes,
  type TreeAdapter,
} from 'parse5';

import {
  HTML_ARTIFACT_MAX_BYTES,
  RESOURCE_HINT_RELS,
} from '@knowtis/shared-types';

export const HTML_ARTIFACT_REJECTION_CODES = [
  'too_large',
  'unparseable',
  'external_url',
  'meta_refresh',
  'base_tag',
  'resource_hint',
  'webrtc',
] as const;
export type HtmlArtifactRejectionCode =
  (typeof HTML_ARTIFACT_REJECTION_CODES)[number];

export interface HtmlArtifactRejection {
  code: HtmlArtifactRejectionCode;
  detail: string;
}

export interface HtmlArtifactMeasure {
  sizeBytes: number;
  sha256: string;
}

type Element = DefaultTreeAdapterTypes.Element;
type Node = DefaultTreeAdapterTypes.Node;

const FATAL_PARSE_ERRORS: ReadonlySet<string> = new Set([
  ErrorCodes.eofBeforeTagName,
  ErrorCodes.eofInTag,
  ErrorCodes.eofInComment,
  ErrorCodes.eofInCdata,
  ErrorCodes.eofInDoctype,
  ErrorCodes.eofInScriptHtmlCommentLikeText,
  ErrorCodes.eofInElementThatCanContainOnlyText,
]);

const URL_ATTRIBUTES: ReadonlySet<string> = new Set([
  'src',
  'href',
  'action',
  'formaction',
  'poster',
  'data',
  'background',
]);
const SRCSET_ATTRIBUTES: ReadonlySet<string> = new Set([
  'srcset',
  'imagesrcset',
]);
const CSS_ATTRIBUTES: ReadonlySet<string> = new Set([
  'style',
  'fill',
  'stroke',
  'filter',
  'mask',
  'clip-path',
  'cursor',
  'marker',
  'marker-start',
  'marker-mid',
  'marker-end',
]);

const BASE_HOST = 'artifact.invalid';
const BASE_URL = `https://${BASE_HOST}/`;
const DETAIL_MAX_CHARS = 200;
const MAX_ELEMENTS_AND_ATTRIBUTES = 10_000;

const HTML_WHITESPACE = /[\t\n\f\r ]+/;
const SRCSET_CANDIDATE = /([^\s,](?:\S*[^\s,])?)(?:,+(?=\s|$)|[^,]*)/g;
const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^"')\s]+))/gi;
const CSS_IMPORT = /@import\s*(?:"([^"]*)"|'([^']*)')/gi;
// `turn:` is also an everyday label, key or event name, so only a string that starts with a URI and names a host counts.
const WEBRTC =
  /RTCPeerConnection|["'`]\s*(?:stuns?|turns?):[^\s"'`{]*(?:[.\]]|:\d)/i;

function reject(
  code: HtmlArtifactRejectionCode,
  detail: string
): HtmlArtifactRejection {
  return { code, detail: detail.slice(0, DETAIL_MAX_CHARS) };
}

function resolveUrl(value: string): URL | null {
  return URL.canParse(value, BASE_URL) ? new URL(value, BASE_URL) : null;
}

function isExternal(value: string): boolean {
  const host = resolveUrl(value)?.host;
  return Boolean(host) && host !== BASE_HOST;
}

function isScriptUrl(value: string): boolean {
  return resolveUrl(value)?.protocol === 'javascript:';
}

function captures(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(pattern)].flatMap((match) =>
    match.slice(1).filter((group) => group !== undefined)
  );
}

function cssUrls(css: string): string[] {
  return [...captures(css, CSS_URL), ...captures(css, CSS_IMPORT)];
}

function textOf(element: Element): string {
  return element.childNodes
    .map((node) => ('value' in node ? node.value : ''))
    .join('');
}

function attributeUrls(name: string, value: string): string[] {
  if (name === 'ping') {
    return value.split(HTML_WHITESPACE);
  }
  if (URL_ATTRIBUTES.has(name)) {
    return [value];
  }
  if (SRCSET_ATTRIBUTES.has(name)) {
    return captures(value, SRCSET_CANDIDATE);
  }
  return CSS_ATTRIBUTES.has(name) ? cssUrls(value) : [];
}

function inspectElement(element: Element): HtmlArtifactRejection | null {
  const { tagName, attrs } = element;
  const attribute = (name: string) =>
    attrs.find((attr) => attr.name === name)?.value.toLowerCase() ?? '';

  if (tagName === 'base') {
    return reject('base_tag', '<base> is not allowed');
  }
  if (tagName === 'meta' && attribute('http-equiv').trim() === 'refresh') {
    return reject('meta_refresh', '<meta http-equiv="refresh"> is not allowed');
  }
  if (tagName === 'link') {
    const hint = attribute('rel')
      .split(HTML_WHITESPACE)
      .find((rel) => RESOURCE_HINT_RELS.includes(rel));
    if (hint) {
      return reject('resource_hint', `<link rel="${hint}"> is not allowed`);
    }
  }

  const urls = [
    ...attrs.flatMap(({ name, value }) => attributeUrls(name, value)),
    ...(tagName === 'style' ? cssUrls(textOf(element)) : []),
  ];
  const external = urls.find(isExternal);
  if (external !== undefined) {
    return reject(
      'external_url',
      `<${tagName}> points to an external URL: ${external}`
    );
  }

  const scripts = [
    ...(tagName === 'script' ? [textOf(element)] : []),
    ...attrs
      .filter(
        ({ name, value }) =>
          name.startsWith('on') ||
          (URL_ATTRIBUTES.has(name) && isScriptUrl(value))
      )
      .map(({ value }) => value),
  ];
  return scripts.some((script) => WEBRTC.test(script))
    ? reject('webrtc', `<${tagName}> uses WebRTC, which is not allowed`)
    : null;
}

class OversizedTreeError extends Error {}

/** Parsing recreates open formatting elements in every block, so a few KiB can grow into gigabytes of tree. */
function boundedTreeAdapter(): TreeAdapter<DefaultTreeAdapterMap> {
  let remaining = MAX_ELEMENTS_AND_ATTRIBUTES;
  return {
    ...defaultTreeAdapter,
    createElement: (tagName, namespace, attrs) => {
      remaining -= 1 + attrs.length;
      if (remaining < 0) {
        throw new OversizedTreeError();
      }
      return defaultTreeAdapter.createElement(tagName, namespace, attrs);
    },
  };
}

function parseBounded(
  html: string
): Result<DefaultTreeAdapterTypes.Document, string> {
  let fatalError: string | undefined;
  try {
    const document = parse(html, {
      treeAdapter: boundedTreeAdapter(),
      scriptingEnabled: false,
      sourceCodeLocationInfo: true,
      onParseError: ({ code }) => {
        fatalError ??= FATAL_PARSE_ERRORS.has(code) ? code : undefined;
      },
    });
    return fatalError ? err(fatalError) : ok(document);
  } catch (error) {
    if (error instanceof OversizedTreeError) {
      return err('the markup expands to too many elements');
    }
    throw error;
  }
}

function childrenOf(node: Node): Node[] {
  const children: Node[] = 'childNodes' in node ? node.childNodes : [];
  return 'content' in node ? [...children, node.content] : children;
}

/** One element per source tag: those the parser recreates share its attribute list, and inspecting each copy would multiply the work. */
function elementsOf(root: Node): Element[] {
  const elements: Element[] = [];
  const inspected = new Set<Element['attrs']>();
  const pending: Node[] = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if ('tagName' in node && !inspected.has(node.attrs)) {
      inspected.add(node.attrs);
      elements.push(node);
    }
    pending.push(...childrenOf(node).toReversed());
  }
  return elements;
}

/** A lint for honest mistakes and cheap injections; the sandbox is what contains the document (ADR 0004). */
export function validateHtmlArtifact(
  html: string
): Result<HtmlArtifactMeasure, HtmlArtifactRejection> {
  const sizeBytes = Buffer.byteLength(html, 'utf8');
  if (sizeBytes > HTML_ARTIFACT_MAX_BYTES) {
    return err(
      reject(
        'too_large',
        `${sizeBytes} bytes; the limit is ${HTML_ARTIFACT_MAX_BYTES}`
      )
    );
  }

  if (html.includes('\0')) {
    return err(reject('unparseable', 'the document has a NUL character'));
  }

  const parsed = parseBounded(html);
  if (parsed.isErr()) {
    return err(reject('unparseable', parsed.error));
  }

  const elements = elementsOf(parsed.value);
  if (!elements.some((element) => element.sourceCodeLocation)) {
    return err(reject('unparseable', 'the document has no HTML elements'));
  }

  const rejection = elements
    .map(inspectElement)
    .find((found) => found !== null);
  return rejection
    ? err(rejection)
    : ok({
        sizeBytes,
        sha256: createHash('sha256').update(html, 'utf8').digest('hex'),
      });
}

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  HTML_ARTIFACT_MAX_BYTES,
  RESOURCE_HINT_RELS,
} from '@knowtis/shared-types';

import {
  validateHtmlArtifact,
  type HtmlArtifactRejection,
} from './html-artifact.validator';

const HOSTILE_INPUT_BUDGET_MS = 400;

const page = (body: string, head = '') =>
  `<!doctype html><html lang="en"><head><title>T</title>${head}</head><body>${body}</body></html>`;

const codeOf = (html: string): HtmlArtifactRejection['code'] | 'accepted' =>
  validateHtmlArtifact(html).match(
    () => 'accepted',
    ({ code }) => code
  );

const padTo = (bytes: number, filler: string) => {
  const room = bytes - Buffer.byteLength(page(''));
  const width = Buffer.byteLength(filler);
  return page(
    filler.repeat(Math.floor(room / width)) + 'x'.repeat(room % width)
  );
};

describe('validateHtmlArtifact', () => {
  it('returns the UTF-8 size and the sha256 of an accepted document', () => {
    const html = page('<p>año 🚀</p>');

    expect(validateHtmlArtifact(html)._unsafeUnwrap()).toEqual({
      sizeBytes: Buffer.byteLength(html, 'utf8'),
      sha256: createHash('sha256').update(html, 'utf8').digest('hex'),
    });
  });

  it.each(['x', 'ñ', '🚀'])(
    'counts bytes, not characters, at the limit with %s',
    (filler) => {
      const atLimit = padTo(HTML_ARTIFACT_MAX_BYTES, filler);
      expect(Buffer.byteLength(atLimit)).toBe(24_576);
      expect(codeOf(atLimit)).toBe('accepted');
      expect(codeOf(padTo(HTML_ARTIFACT_MAX_BYTES + 1, filler))).toBe(
        'too_large'
      );
    }
  );

  it.each([
    ['nothing', ''],
    ['whitespace', ' \n '],
    ['plain text', 'just some prose'],
    ['a script cut off', '<!doctype html><script>const a = 1;'],
    ['a style cut off', '<style>body { color: red'],
    ['a tag cut off', '<main><p class="a'],
    ['a comment cut off', '<p>a</p><!-- todo'],
    ['a NUL character', page('a\0b')],
    ['a NUL inside CDATA', page('<svg><![CDATA[\0]]></svg>')],
  ])('rejects %s as unparseable', (_, html) => {
    expect(codeOf(html)).toBe('unparseable');
  });

  it.each([
    ['img src', '<img src="https://evil.test/a.png">'],
    ['protocol-relative src', '<img src="//evil.test/a.png">'],
    ['backslash src', '<img src="\\\\evil.test/a.png">'],
    ['scheme split by a newline', '<img src="ht\ntps://evil.test/a.png">'],
    ['uppercase scheme', '<IMG SRC=" HTTPS://evil.test/a.png">'],
    ['link href', '<a href="https://evil.test">x</a>'],
    ['ping', '<a href="#a" ping="https://evil.test/a">x</a>'],
    ['ping later', '<a href="#a" ping="/a\nhttps://evil.test/a">x</a>'],
    ['svg xlink:href', '<svg><use xlink:href="https://evil.test/#a"/></svg>'],
    ['form action', '<form action="https://evil.test"></form>'],
    ['formaction', '<button formaction="https://evil.test">x</button>'],
    ['poster', '<video poster="https://evil.test/a.png"></video>'],
    ['srcset first', '<img srcset="https://evil.test/a.png 1x">'],
    ['srcset later', '<img srcset="a.png 1x,https://evil.test/a.png 2x">'],
    ['srcset after a comma', '<img srcset="a.png, https://evil.test/a.png">'],
    ['script src', '<script src="https://evil.test/a.js"></script>'],
    ['style attribute', '<p style="background:url(https://evil.test/a)">x</p>'],
    [
      'style url()',
      '<style>p{background:URL( "https://evil.test/a" )}</style>',
    ],
    ['style @import', '<style>@import "https://evil.test/a.css";</style>'],
    ['svg fill', '<svg><rect fill="url(https://evil.test/#g)"/></svg>'],
    ['svg filter', '<svg><g filter="url(//evil.test/#f)"/></svg>'],
    ['noscript', '<noscript><img src="https://evil.test/a"></noscript>'],
    ['a template', '<template><img src="https://evil.test/a"></template>'],
  ])('rejects an external URL in %s', (_, body) => {
    expect(codeOf(page(body))).toBe('external_url');
  });

  it.each([
    ['data image', '<img src="data:image/png;base64,iVBOR//8=">'],
    ['data srcset', '<img srcset="data:image/png;base64,iVBOR//8= 1x">'],
    ['fragment link', '<a href="#top">x</a>'],
    [
      'css data url that names a namespace',
      `<style>p{background:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E")}</style>`,
    ],
    ['svg gradient', '<svg><rect fill="url(#g)"/></svg>'],
    [
      'a URL in prose',
      '<p>See https://example.test or url(https://a.test)</p>',
    ],
    [
      'a URL in script text',
      '<script>const ns = "http://www.w3.org/2000/svg";</script>',
    ],
    [
      'a turn label',
      '<script>label.textContent = "Turn: " + player; s = {turn:1}</script>',
    ],
    ['a turn event', '<script>emit("turn:end"); go("turn:left")</script>'],
    [
      'a turn template',
      '<script>el.textContent = `Turn:${state.player}`</script>',
    ],
    ['a namespaced turn event', '<script>emit("turn:player:next")</script>'],
    ['WebRTC in prose', '<p>RTCPeerConnection uses stun:host servers</p>'],
    ['an icon link', '<link rel="icon" href="data:,">'],
  ])('accepts %s', (_, body) => {
    expect(codeOf(page(body))).toBe('accepted');
  });

  it('rejects a meta refresh in any case, inside templates too', () => {
    const refresh = '<meta HTTP-EQUIV="Refresh" content="0;url=/x">';
    expect(codeOf(page('', refresh))).toBe('meta_refresh');
    expect(codeOf(page(`<template>${refresh}</template>`))).toBe(
      'meta_refresh'
    );
  });

  it('accepts other http-equiv metas', () => {
    expect(
      codeOf(page('', '<meta http-equiv="content-type" content="text/html">'))
    ).toBe('accepted');
  });

  it('rejects a meta refresh and a base inside noscript', () => {
    expect(
      codeOf(
        page('', '<noscript><meta http-equiv="refresh" content="0"></noscript>')
      )
    ).toBe('meta_refresh');
    expect(codeOf(page('<noscript><base href="/"></noscript>'))).toBe(
      'base_tag'
    );
  });

  it('rejects a base element', () => {
    expect(codeOf(page('', '<base target="_top">'))).toBe('base_tag');
  });

  it.each([...RESOURCE_HINT_RELS, 'stylesheet PRELOAD'])(
    'rejects a link with the hint rel %s',
    (rel) => {
      expect(codeOf(page('', `<link rel="${rel}" href="//evil.test">`))).toBe(
        'resource_hint'
      );
    }
  );

  it.each([
    '<script>new RTCPeerConnection()</script>',
    '<script>new webkitRTCPeerConnection()</script>',
    '<script>const s = { urls: "stun:evil.test" }</script>',
    "<script>const s = { urls: 'TURNS:evil.test' }</script>",
    '<button onclick="new RTCPeerConnection()">x</button>',
    '<a href=" JavaScript:new RTCPeerConnection()">x</a>',
    '<a href="java&#10;script:new RTCPeerConnection()">x</a>',
    '<script>const s = { urls: "stun:host:3478" }</script>',
    '<script>const s = { urls: "turn:[::1]" }</script>',
  ])('rejects WebRTC in %s', (body) => {
    expect(codeOf(page(body))).toBe('webrtc');
  });

  it('survives nesting as deep as the size cap allows', () => {
    expect(codeOf('<div>'.repeat(4_900))).toBe('accepted');
  });

  it.each([
    [
      'formatting elements recreated in every paragraph',
      `<p>${Array.from({ length: 1_400 }, (_, i) => `<b a${i}>`).join('')}${'<p>x'.repeat(3_000)}`,
      'unparseable',
    ],
    [
      'attributes recreated in every paragraph',
      `<p><b ${Array.from({ length: 2_000 }, (_, i) => `a${i}`).join(' ')}>${'<p>x'.repeat(3_000)}`,
      'unparseable',
    ],
    [
      'a long srcset recreated in every paragraph',
      `<p><b srcset="${'a, '.repeat(4_000)}">${'<p>x'.repeat(3_000)}`,
      'accepted',
    ],
    [
      'a long style recreated in every paragraph',
      `<p><b style="${'url(a)'.repeat(2_000)}">${'<p>x'.repeat(3_000)}`,
      'accepted',
    ],
    ['a blank srcset', `<img srcset="${' '.repeat(24_400)}">`, 'accepted'],
    ['a srcset of commas', `<img srcset="${','.repeat(24_400)}">`, 'accepted'],
  ])('answers quickly on %s', (_, html, expected) => {
    expect(Buffer.byteLength(html)).toBeLessThanOrEqual(
      HTML_ARTIFACT_MAX_BYTES
    );
    const start = performance.now();
    expect(codeOf(html)).toBe(expected);
    expect(performance.now() - start).toBeLessThan(HOSTILE_INPUT_BUDGET_MS);
  });

  it('keeps the rejection detail short', () => {
    const { detail } = validateHtmlArtifact(
      page(`<img src="https://evil.test/${'a'.repeat(5_000)}">`)
    )._unsafeUnwrapErr();
    expect(detail).toContain('https://evil.test/');
    expect(detail).toHaveLength(200);

    const longTag = validateHtmlArtifact(
      page(`<x-${'a'.repeat(5_000)} src="https://evil.test">`)
    )._unsafeUnwrapErr();
    expect(longTag.detail).toHaveLength(200);
  });
});

import { describe, expect, it } from 'vitest';

import { toStorableText } from './storable-text';

const NUL = '\u0000';
const HIGH = '\uD83D';
const LOW = '\uDE80';
const REPLACEMENT = '\uFFFD';

describe('toStorableText', () => {
  it.each([
    ['a NUL', `Trip${NUL} budget`, 'Trip budget'],
    ['every NUL', `${NUL}a${NUL}${NUL}b${NUL}`, 'ab'],
    ['a high surrogate alone', `a${HIGH}b`, `a${REPLACEMENT}b`],
    ['a low surrogate alone', `a${LOW}b`, `a${REPLACEMENT}b`],
    ['a pair in the wrong order', LOW + HIGH, REPLACEMENT + REPLACEMENT],
    ['a pair split by a NUL', HIGH + NUL + LOW, '🚀'],
  ])('makes a string with %s storable', (_what, text, stored) => {
    expect(toStorableText(text)).toBe(stored);
  });

  it('cleans every string at any depth, keys included', () => {
    expect(
      toStorableText({
        [`ti${NUL}tle`]: `a${NUL}`,
        list: [`b${NUL}`, { [`k${HIGH}`]: [`c${LOW}`] }],
      })
    ).toEqual({
      title: 'a',
      list: ['b', { [`k${REPLACEMENT}`]: [`c${REPLACEMENT}`] }],
    });
  });

  it.each([
    ['before', { [`html${NUL}`]: 'planted', html: 'checked' }],
    ['after', { html: 'checked', [`html${NUL}`]: 'planted' }],
  ])(
    'never lets a dirty key written %s a clean one take its place',
    (_where, input) => {
      expect(toStorableText(input)).toEqual({ html: 'checked' });
    }
  );

  it('keeps clean values as they are', () => {
    const clean = {
      text: 'año 🚀 👩‍🚀 e\u0301 \uFFFD \u0001\t\r\n "\\u0000" </script>',
      nested: [{ count: 1.5, zero: 0, on: true, off: false, none: null }, []],
      '': '',
    };

    expect(toStorableText(clean)).toEqual(clean);
    expect(JSON.stringify(toStorableText(clean))).toBe(JSON.stringify(clean));
  });

  it('keeps a key named __proto__ as data', () => {
    const input: unknown = JSON.parse('{"__proto__":{"a":"b"}}');

    expect(JSON.stringify(toStorableText(input))).toBe(
      '{"__proto__":{"a":"b"}}'
    );
  });
});

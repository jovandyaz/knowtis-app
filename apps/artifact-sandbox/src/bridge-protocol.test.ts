import { describe, expect, it } from 'vitest';

import {
  createRateLimiter,
  isConnectMessage,
  parseChildMessage,
  parseHostMessage,
} from './bridge-protocol';

describe('isConnectMessage', () => {
  it('accepts the connect message at the current protocol version', () => {
    expect(
      isConnectMessage({ type: 'knowtis-sandbox:connect', version: 1 })
    ).toBe(true);
  });

  it.each([
    null,
    'knowtis-sandbox:connect',
    { type: 'knowtis-sandbox:connect' },
    { type: 'knowtis-sandbox:connect', version: 2 },
    { type: 'knowtis-sandbox:connect', version: '1' },
    { type: 'render', version: 1 },
  ])('refuses %j', (data) => {
    expect(isConnectMessage(data)).toBe(false);
  });
});

describe('parseHostMessage', () => {
  it.each([true, false])(
    'keeps only the known fields of a render with scriptsEnabled %s',
    (scriptsEnabled) => {
      expect(
        parseHostMessage({
          type: 'render',
          sequence: 7,
          html: '<p>x</p>',
          scriptsEnabled,
          extra: 'dropped',
        })
      ).toEqual({
        type: 'render',
        sequence: 7,
        html: '<p>x</p>',
        scriptsEnabled,
      });
    }
  );

  it('accepts stop', () => {
    expect(parseHostMessage({ type: 'stop' })).toEqual({ type: 'stop' });
  });

  it.each([
    undefined,
    { type: 'render', sequence: 1, html: 1, scriptsEnabled: true },
    { type: 'render', sequence: 1, html: '<p>x</p>' },
    { type: 'render', sequence: 1, html: '<p>x</p>', scriptsEnabled: 'yes' },
    { type: 'render', html: '<p>x</p>', scriptsEnabled: true },
    { type: 'render', sequence: '1', html: '<p>x</p>', scriptsEnabled: true },
    { type: 'render', sequence: 1.5, html: '<p>x</p>', scriptsEnabled: true },
    {
      type: 'render',
      sequence: Number.NaN,
      html: '<p>x</p>',
      scriptsEnabled: true,
    },
    { type: 'ready' },
  ])('refuses %j', (data) => {
    expect(parseHostMessage(data)).toBeNull();
  });
});

describe('parseChildMessage', () => {
  it.each([
    [{ type: 'ready' }, { type: 'ready' }],
    [
      { type: 'resize', height: 120.2 },
      { type: 'resize', height: 121 },
    ],
    [
      { type: 'resize', height: 4001 },
      { type: 'resize', height: 4000 },
    ],
    [
      { type: 'resize', height: -5 },
      { type: 'resize', height: 0 },
    ],
    [
      { type: 'error', message: 'boom', stack: 'dropped' },
      { type: 'error', message: 'boom' },
    ],
    [
      { type: 'uncontained', message: 'host is missing', stack: 'dropped' },
      { type: 'uncontained', message: 'host is missing' },
    ],
  ])('turns %j into %j', (data, expected) => {
    expect(parseChildMessage(data)).toEqual(expected);
  });

  it.each(['error', 'uncontained'])(
    'cuts the message of an %s to 500 characters',
    (type) => {
      expect(parseChildMessage({ type, message: 'x'.repeat(600) })).toEqual({
        type,
        message: 'x'.repeat(500),
      });
    }
  );

  it.each([
    null,
    { type: 'resize', height: Number.NaN },
    { type: 'resize', height: Number.POSITIVE_INFINITY },
    { type: 'resize', height: '100' },
    { type: 'error', message: 42 },
    { type: 'uncontained' },
    { type: 'navigated-away' },
    { type: 'render', html: '', scriptsEnabled: true },
    { type: 'knowtis-sandbox:connect', version: 1 },
  ])('refuses %o', (data) => {
    expect(parseChildMessage(data)).toBeNull();
  });
});

describe('createRateLimiter', () => {
  it('allows the limit within a rolling second and frees a slot once the oldest is a second old', () => {
    let now = 0;
    const allow = createRateLimiter(3, () => now);

    expect([allow(), allow(), allow(), allow()]).toEqual([
      true,
      true,
      true,
      false,
    ]);
    now = 999;
    expect(allow()).toBe(false);
    now = 1000;
    expect([allow(), allow(), allow(), allow()]).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });
});

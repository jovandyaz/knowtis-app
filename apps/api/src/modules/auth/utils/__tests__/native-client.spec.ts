import { describe, expect, it } from 'vitest';

import { resolveNativePlatform } from '../native-client';

const IOS_ORIGIN = 'capacitor://localhost';

describe('resolveNativePlatform', () => {
  it('resolves iOS when the header and the Capacitor iOS origin agree', () => {
    expect(resolveNativePlatform(IOS_ORIGIN, 'ios')).toBe('ios');
  });

  it('ignores the native header from a web origin', () => {
    expect(resolveNativePlatform('https://knowtis.app', 'ios')).toBeNull();
  });

  it('ignores the native origin without the header', () => {
    expect(resolveNativePlatform(IOS_ORIGIN, undefined)).toBeNull();
  });

  it('ignores a header naming a platform the origin does not belong to', () => {
    expect(resolveNativePlatform(IOS_ORIGIN, 'android')).toBeNull();
  });

  it('does not accept the Android app yet', () => {
    expect(resolveNativePlatform('https://localhost', 'android')).toBeNull();
  });

  it('compares the header exactly, without trimming or case folding', () => {
    expect(resolveNativePlatform(IOS_ORIGIN, 'IOS ')).toBeNull();
  });

  it('ignores the header without an origin', () => {
    expect(resolveNativePlatform(undefined, 'ios')).toBeNull();
  });

  it('ignores a header naming an inherited object key', () => {
    expect(resolveNativePlatform(IOS_ORIGIN, 'constructor')).toBeNull();
  });
});

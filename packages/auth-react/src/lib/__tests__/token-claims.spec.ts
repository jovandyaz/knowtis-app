import { parseTokenExpiry, parseTokenSubject } from '../utils/token-claims';

function createJwt(payload: Record<string, unknown>): string {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = btoa(JSON.stringify(payload))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `${header}.${body}.fake-signature`;
}

const BASE64URL_ONLY_PAYLOAD = { sub: 'user-1', email: 'a~~~>?@b.com' };

describe('parseTokenSubject', () => {
  it('names the user a token was issued to', () => {
    expect(parseTokenSubject(createJwt({ sub: 'user-1' }))).toBe('user-1');
  });

  it('reads a payload whose encoding is only valid as base64url', () => {
    const token = createJwt(BASE64URL_ONLY_PAYLOAD);

    expect(token.split('.')[1]).toMatch(/[-_]/);
    expect(parseTokenSubject(token)).toBe('user-1');
  });

  it('reads a subject outside ASCII', () => {
    const payload = Buffer.from('{"sub":"josé-名前"}').toString('base64url');

    expect(parseTokenSubject(`header.${payload}.signature`)).toBe('josé-名前');
  });

  it.each([
    ['a token without a subject', createJwt({ exp: 1 })],
    ['a subject that is not text', createJwt({ sub: 7 })],
    ['something that is no token', 'opaque'],
  ])('names nobody for %s', (_label, token) => {
    expect(parseTokenSubject(token)).toBeNull();
  });
});

describe('parseTokenExpiry', () => {
  it('should extract exp claim and convert to milliseconds', () => {
    const expSeconds = 1700000000;
    const token = createJwt({ sub: '1', exp: expSeconds });

    expect(parseTokenExpiry(token)).toBe(expSeconds * 1000);
  });

  it('should return null for JWT without exp claim', () => {
    const token = createJwt({ sub: '1' });

    expect(parseTokenExpiry(token)).toBeNull();
  });

  it('should return null for malformed token', () => {
    expect(parseTokenExpiry('not-a-jwt')).toBeNull();
    expect(parseTokenExpiry('')).toBeNull();
    expect(parseTokenExpiry('a.b')).toBeNull();
  });

  it('should return null for non-numeric exp', () => {
    const token = createJwt({ exp: 'not-a-number' });

    expect(parseTokenExpiry(token)).toBeNull();
  });

  it('should return null for invalid base64 payload', () => {
    expect(parseTokenExpiry('header.!!!invalid!!!.signature')).toBeNull();
  });
});

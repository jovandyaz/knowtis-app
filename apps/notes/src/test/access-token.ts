function encodePart(value: object): string {
  return btoa(JSON.stringify(value))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** Shaped like the API's, for code that reads the user id from the token. `use`
 *  tells two tokens of the same user apart. */
export function accessTokenFor(userId: string, use = 'any'): string {
  const header = encodePart({ alg: 'HS256', typ: 'JWT' });
  return `${header}.${encodePart({ sub: userId, use })}.signature`;
}

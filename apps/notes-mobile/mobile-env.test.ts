import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

function read(file: string): string[] {
  return readFileSync(resolve(import.meta.dirname, file), 'utf8').split('\n');
}

function mobileEnv(): Map<string, string> {
  return new Map(
    read('.env.mobile')
      .map((line) => /^([A-Z0-9_]+)=(.*)$/.exec(line))
      .filter((match) => match !== null)
      .map(([, key, value]) => [key, value])
  );
}

function exampleViteKeys(): string[] {
  return read('../notes/.env.example')
    .map((line) => /^#?\s*(VITE_[A-Z0-9_]+)=/.exec(line)?.[1])
    .filter((key): key is string => key !== undefined);
}

describe('.env.mobile', () => {
  it('sets every VITE_ key of the notes .env.example', () => {
    const env = mobileEnv();
    const missing = exampleViteKeys().filter((key) => !env.has(key));
    expect(missing).toEqual([]);
  });

  it('builds React for production', () => {
    expect(mobileEnv().get('NODE_ENV')).toBe('production');
  });

  it.each(['VITE_API_URL', 'VITE_WS_URL'])(
    'points %s at a remote https host',
    (key) => {
      const url = new URL(mobileEnv().get(key) ?? '');
      expect(url.protocol).toBe('https:');
      expect(LOOPBACK_HOSTS).not.toContain(url.hostname);
    }
  );
});

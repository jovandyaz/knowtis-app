import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const NOTES_DIR = resolve(import.meta.dirname, '..');

function viteKeys(file: string): string[] {
  return readFileSync(resolve(NOTES_DIR, file), 'utf8')
    .split('\n')
    .map((line) => /^#?\s*(VITE_[A-Z0-9_]+)=/.exec(line)?.[1])
    .filter((key): key is string => key !== undefined);
}

describe('.env.mobile', () => {
  it('sets every VITE_ key of .env.example so none comes from the developer env', () => {
    const set = new Set(viteKeys('.env.mobile'));
    const missing = viteKeys('.env.example').filter((key) => !set.has(key));
    expect(missing).toEqual([]);
  });
});

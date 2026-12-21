import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

function viteKeys(file: string): string[] {
  return readFileSync(resolve(import.meta.dirname, file), 'utf8')
    .split('\n')
    .map((line) => /^#?\s*(VITE_[A-Z0-9_]+)=/.exec(line)?.[1])
    .filter((key): key is string => key !== undefined);
}

describe('.env.mobile', () => {
  it('sets every VITE_ key of the notes .env.example', () => {
    const set = new Set(viteKeys('.env.mobile'));
    const missing = viteKeys('../notes/.env.example').filter(
      (key) => !set.has(key)
    );
    expect(missing).toEqual([]);
  });
});

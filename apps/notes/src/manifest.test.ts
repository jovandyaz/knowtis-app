import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

interface ManifestIcon {
  src: string;
  sizes: string;
  purpose?: string;
}

const PUBLIC_DIR = resolve(import.meta.dirname, '../public');
const manifest = JSON.parse(
  readFileSync(resolve(PUBLIC_DIR, 'manifest.webmanifest'), 'utf8')
) as Record<string, unknown> & { icons: ManifestIcon[] };

describe('web app manifest', () => {
  it('is installable as a standalone app', () => {
    expect(manifest).toMatchObject({
      id: '/',
      name: 'Knowtis',
      display: 'standalone',
      start_url: '/',
      theme_color: '#7B3CCF',
    });
    expect(manifest.background_color).toMatch(/^#[0-9A-Fa-f]{6}$/);
  });

  it('ships 192, 512 and maskable icons that exist on disk', () => {
    const sizes = manifest.icons.map((icon) => icon.sizes);
    expect(sizes).toEqual(expect.arrayContaining(['192x192', '512x512']));
    expect(manifest.icons.some((icon) => icon.purpose === 'maskable')).toBe(
      true
    );
    for (const icon of manifest.icons) {
      expect(existsSync(resolve(PUBLIC_DIR, `.${icon.src}`))).toBe(true);
    }
  });

  it('is linked from index.html', () => {
    const html = readFileSync(resolve(PUBLIC_DIR, '../index.html'), 'utf8');
    expect(html).toContain(
      '<link rel="manifest" href="/manifest.webmanifest" />'
    );
  });
});

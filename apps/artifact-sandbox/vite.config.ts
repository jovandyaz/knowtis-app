import { resolve } from 'node:path';

import { nxViteTsPaths } from '@nx/vite/plugins/nx-tsconfig-paths.plugin';
import { defineConfig, loadEnv } from 'vite';

import { parseParentOrigins } from './src/parent-origins';

export default defineConfig(({ mode }) => {
  // A malformed list fails the build here, but an unset one still builds with
  // the local default, so the owner's deploy steps check the production value.
  parseParentOrigins(
    loadEnv(mode, __dirname, 'VITE_').VITE_ARTIFACT_PARENT_ORIGINS
  );

  return {
    root: __dirname,
    cacheDir: '../../node_modules/.vite/apps/artifact-sandbox',
    plugins: [nxViteTsPaths()],
    build: {
      outDir: '../../dist/apps/artifact-sandbox',
      emptyOutDir: true,
      reportCompressedSize: true,
      modulePreload: { polyfill: false },
      rollupOptions: {
        input: resolve(__dirname, 'v1/frame.html'),
      },
    },
    server: {
      port: 4500,
      host: 'localhost',
    },
    preview: {
      port: 4501,
      host: 'localhost',
    },
  };
});

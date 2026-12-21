import { resolve } from 'node:path';

import { nxViteTsPaths } from '@nx/vite/plugins/nx-tsconfig-paths.plugin';
import { defineConfig, loadEnv } from 'vite';

import { parseParentOrigins } from './src/parent-origins';

export default defineConfig(({ mode }) => {
  // Parsing here fails the build, instead of shipping a shim that refuses the
  // app, on a malformed list or on an unset one in a Vercel build.
  parseParentOrigins(
    loadEnv(mode, __dirname, 'VITE_').VITE_ARTIFACT_PARENT_ORIGINS,
    { vercelBuild: process.env['VERCEL'] === '1' }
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

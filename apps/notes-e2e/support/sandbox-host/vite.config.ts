import { resolve } from 'node:path';

import { nxViteTsPaths } from '@nx/vite/plugins/nx-tsconfig-paths.plugin';
import react from '@vitejs/plugin-react-swc';
import { defineConfig } from 'vite';

import { SANDBOX_CANARY_HOST_PATH } from '../environment';

// Built into the notes build so the notes preview serves it from the app's own
// origin: Chromium refuses to let a page fulfilled by page.route frame a local origin.
export default defineConfig({
  root: __dirname,
  base: SANDBOX_CANARY_HOST_PATH,
  cacheDir: '../../../../node_modules/.vite/apps/notes-e2e/sandbox-host',
  plugins: [react(), nxViteTsPaths()],
  build: {
    outDir: resolve(
      __dirname,
      `../../../../dist/apps/notes${SANDBOX_CANARY_HOST_PATH}`
    ),
    emptyOutDir: true,
    reportCompressedSize: false,
  },
});

import { resolve } from 'path';

import { isAgent } from 'std-env';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // @nx/vitest:test injects `reporters: []` whenever the config it loads does
    // not set them, and a failure then reaches CI as a bare exit code. Measured:
    // silent in every project whose config the executor loads (`root`, `config`
    // or `configFile`); adding one to a project would silence it too.
    reporters: [isAgent ? 'agent' : 'default'],
    globals: true,
    environment: 'jsdom',
    include: ['src/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
  },
  resolve: {
    alias: {
      '@jovandyaz/auth': resolve(
        __dirname,
        '../../../packages/auth/src/index.ts'
      ),
      '@knowtis/api-client': resolve(
        __dirname,
        '../../api-client/src/index.ts'
      ),
      '@knowtis/shared-types': resolve(
        __dirname,
        '../../../packages/shared/types/src/index.ts'
      ),
      '@knowtis/shared-util': resolve(
        __dirname,
        '../../../packages/shared/util/src/index.ts'
      ),
    },
  },
});

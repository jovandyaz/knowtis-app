import { isAgent } from 'std-env';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // @nx/vitest swallows the default reporter, so a failure surfaces as a bare
    // exit code with no test name or assertion.
    reporters: [isAgent ? 'agent' : 'default'],
    environment: 'node',
    include: ['*.test.ts'],
  },
});

import { createMemoryHistory, createRouter } from '@tanstack/react-router';

import { vi } from 'vitest';

// The first import of the route tree can outlast a test's time limit on a busy
// machine, so it is paid while the test file loads.
import '../routeTree.gen';

/** Modules start over, as in a new document, so the boot runs again. */
export async function loadPage(path: string) {
  vi.resetModules();
  const { routeTree } = await import('../routeTree.gen');
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await router.load();
  return router;
}

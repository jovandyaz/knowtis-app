import { createMemoryHistory, createRouter } from '@tanstack/react-router';

import { vi } from 'vitest';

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

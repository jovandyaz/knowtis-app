import { createMemoryHistory, createRouter } from '@tanstack/react-router';

import { vi } from 'vitest';

/** Loads a URL the way a fresh document does: every module starts over, so the
 *  session comes from storage and the boot runs again. */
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

import { createFileRoute, Outlet, redirect } from '@tanstack/react-router';

import { resolveAdminAccess } from '@/auth/admin-gate';
import { authStore } from '@/auth/setup';
import { AppShell } from '@/components/AppShell';
import { ROUTES } from '@/config/routes.config';
import { NotFoundPage } from '@/pages/NotFoundPage';

export const Route = createFileRoute('/_authenticated')({
  // The router runs this gate even when the root `beforeLoad` failed, and an
  // admin whose role could not be loaded would be taken for a non-admin.
  beforeLoad: ({ context }) => {
    if (!context.sessionRestored) {
      return;
    }
    const { isAuthenticated, user } = authStore.getState();
    const access = resolveAdminAccess({ isAuthenticated, user });
    if (access === 'unauthenticated') {
      throw redirect({ to: ROUTES.LOGIN });
    }
    if (access === 'forbidden') {
      throw redirect({ to: ROUTES.FORBIDDEN });
    }
  },
  component: () => (
    <AppShell>
      <Outlet />
    </AppShell>
  ),
  notFoundComponent: NotFoundPage,
});

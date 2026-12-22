import { createFileRoute, redirect } from '@tanstack/react-router';

import { resolveAdminAccess } from '@/auth/admin-gate';
import { authStore } from '@/auth/setup';
import { ROUTES } from '@/config/routes.config';
import { ForbiddenPage } from '@/pages/ForbiddenPage';

export const Route = createFileRoute('/forbidden')({
  beforeLoad: () => {
    const access = resolveAdminAccess(authStore.getState());
    if (access === 'unauthenticated') {
      throw redirect({ to: ROUTES.LOGIN });
    }
    if (access === 'allowed') {
      throw redirect({ to: ROUTES.ROOT });
    }
  },
  component: ForbiddenPage,
});

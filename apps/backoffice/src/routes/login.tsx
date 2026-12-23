import { createFileRoute, redirect } from '@tanstack/react-router';

import { resolveAdminAccess } from '@/auth/admin-gate';
import { authStore } from '@/auth/setup';
import { ROUTES } from '@/config/routes.config';
import { LoginPage } from '@/pages/LoginPage';

export const Route = createFileRoute('/login')({
  // A wrong password answers 401, which ends whatever session is signed in, so
  // the form must not be offered over one.
  beforeLoad: () => {
    if (resolveAdminAccess(authStore.getState()) !== 'unauthenticated') {
      throw redirect({ to: ROUTES.ROOT });
    }
  },
  component: LoginPage,
});

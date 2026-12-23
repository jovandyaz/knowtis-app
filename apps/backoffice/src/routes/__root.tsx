import { useState } from 'react';

import { createRootRoute, Outlet } from '@tanstack/react-router';

import { resolveAdminAccess } from '@/auth/admin-gate';
import { authStore, initAuthOnce, performLogout } from '@/auth/setup';
import { AppShell } from '@/components/AppShell';
import { NotFoundPage } from '@/pages/NotFoundPage';
import { AppProviders } from '@/providers/AppProviders';
import { useAuthUser, useIsAuthenticated } from '@jovandyaz/auth-react';

import { ErrorState, LoadingButton } from '@knowtis/design-system';

export const Route = createRootRoute({
  beforeLoad: async () => {
    await initAuthOnce();
    return { sessionRestored: true };
  },
  component: RootComponent,
  errorComponent: RootErrorBoundary,
  notFoundComponent: RootNotFound,
});

function RootErrorBoundary({ error }: { error: Error }) {
  const isAuthenticated = authStore((state) => state.isAuthenticated);
  const [isSigningOut, setIsSigningOut] = useState(false);

  const signOut = () => {
    setIsSigningOut(true);
    void performLogout();
  };

  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-2">
      <ErrorState
        title="Something went wrong"
        message={error.message}
        {...(!isSigningOut && { onRetry: () => window.location.reload() })}
        fullHeight={false}
      />
      {isAuthenticated && (
        <LoadingButton
          variant="ghost"
          size="sm"
          loading={isSigningOut}
          loadingText="Signing out..."
          onClick={signOut}
        >
          Sign out
        </LoadingButton>
      )}
    </div>
  );
}

// An unmatched top-level path never enters the pathless _authenticated layout,
// so its admin gate and app shell are not applied unless this component does it.
function RootNotFound() {
  const isAuthenticated = useIsAuthenticated();
  const user = useAuthUser();

  if (resolveAdminAccess({ isAuthenticated, user }) !== 'allowed') {
    return (
      <div className="flex min-h-screen items-center justify-center p-4">
        <NotFoundPage />
      </div>
    );
  }

  return (
    <AppShell>
      <NotFoundPage />
    </AppShell>
  );
}

function RootComponent() {
  return (
    <AppProviders>
      <div className="min-h-screen bg-(--background)">
        <Outlet />
      </div>
    </AppProviders>
  );
}

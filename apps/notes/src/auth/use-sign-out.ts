import { useAuthStore, useLogout } from '@jovandyaz/auth-react';

import { redirectToLoginWithReload } from './redirect-to-login';
import { reloadApp } from './reload-app';
import { isShownUserReplaced } from './session-owner';

/** The sign-out of every log out button. When the session of this browser is
 *  another user's, it ends nothing and opens the app as that user. */
export function useSignOut(): () => void {
  const authStore = useAuthStore();
  const { mutateAsync: logout } = useLogout();

  return () => {
    if (isShownUserReplaced(authStore)) {
      reloadApp();
      return;
    }
    void logout().finally(redirectToLoginWithReload);
  };
}

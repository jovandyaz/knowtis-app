import {
  createAuthApiMock,
  createAuthWrapper,
  HARNESS_PROFILE,
} from '@/test/auth-harness';
import { useAuthUser } from '@jovandyaz/auth-react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountSection } from './AccountSection';

const closeSpy = vi.fn();
const redirectSpy = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));
vi.mock('@/stores/settings.store', () => ({
  useSettingsStore: (sel: (s: { close: () => void }) => unknown) =>
    sel({ close: closeSpy }),
}));
vi.mock('@/auth/redirect-to-login', () => ({
  redirectToLoginWithReload: () => redirectSpy(),
}));

function SignedInOnly() {
  return useAuthUser() ? <AccountSection /> : null;
}

describe('AccountSection logout', () => {
  beforeEach(() => vi.clearAllMocks());

  it('signs out at once and reloads into login when the session ended, so nothing in memory leaks to the next user', async () => {
    let endSession: () => void = () => undefined;
    const logout = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          endSession = resolve;
        })
    );
    render(<SignedInOnly />, {
      wrapper: createAuthWrapper(createAuthApiMock({ logout }), {
        user: HARNESS_PROFILE,
      }),
    });

    await userEvent.click(screen.getByRole('button', { name: /logOut/i }));

    await vi.waitFor(() => expect(logout).toHaveBeenCalledOnce());
    expect(screen.queryByRole('button', { name: /logOut/i })).toBeNull();
    expect(closeSpy).toHaveBeenCalledOnce();
    expect(redirectSpy).not.toHaveBeenCalled();
    endSession();
    await vi.waitFor(() => expect(redirectSpy).toHaveBeenCalledOnce());
  });
});

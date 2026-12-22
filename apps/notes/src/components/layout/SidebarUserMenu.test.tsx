import type { ReactElement } from 'react';

import { useNavigate } from '@tanstack/react-router';

import { AUTH_STORAGE_KEY } from '@/auth/constants';
import { redirectToLoginWithReload } from '@/auth/redirect-to-login';
import { reloadApp } from '@/auth/reload-app';
import i18n from '@/lib/i18n';
import { useSettingsStore } from '@/stores/settings.store';
import {
  createAuthApiMock,
  createAuthWrapper,
  HARNESS_PROFILE,
} from '@/test/auth-harness';
import { useAuthUser } from '@jovandyaz/auth-react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SidebarUserMenu } from './SidebarUserMenu';

vi.mock('@tanstack/react-router', () => ({
  useNavigate: vi.fn(() => vi.fn()),
}));
vi.mock('@/auth/redirect-to-login', () => ({
  redirectToLoginWithReload: vi.fn(),
}));
vi.mock('@/auth/reload-app', () => ({ reloadApp: vi.fn() }));

function renderMenu(menu: ReactElement, api = createAuthApiMock()) {
  function SignedInOnly() {
    return useAuthUser() ? menu : null;
  }
  return render(<SignedInOnly />, {
    wrapper: createAuthWrapper(api, { user: HARNESS_PROFILE }),
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  await i18n.changeLanguage('en');
  useSettingsStore.setState({ isOpen: false });
});

describe('SidebarUserMenu', () => {
  it('names the account once and keeps its trigger focusable and touch-sized', async () => {
    renderMenu(<SidebarUserMenu username="Ada Lovelace" />);
    const trigger = screen.getByRole('button', {
      name: 'Account: Ada Lovelace',
    });
    expect(trigger).toHaveClass('min-h-11', 'focus-visible:ring-2');
    expect(trigger.parentElement).toHaveClass(
      'shrink-0',
      'p-3',
      'border-t',
      'border-border'
    );
    const avatar = trigger.querySelector('[data-initials="AL"]');
    expect(avatar).toHaveAttribute('aria-hidden', 'true');
    expect(avatar).toHaveClass('h-8', 'w-8');
    expect(screen.getByText('Ada Lovelace')).toHaveClass('truncate', 'min-w-0');
    await userEvent.tab();
    expect(trigger).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await userEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
    expect(useSettingsStore.getState().isOpen).toBe(true);
  });

  it('localizes the contextual account name in Spanish', async () => {
    await i18n.changeLanguage('es');
    renderMenu(<SidebarUserMenu username="Ada" />);
    expect(
      screen.getByRole('button', { name: 'Cuenta: Ada' })
    ).toBeInTheDocument();
  });

  it('preserves the guest sign-in action', async () => {
    const navigate = vi.fn();
    vi.mocked(useNavigate).mockReturnValue(navigate);
    renderMenu(<SidebarUserMenu username="" isAnonymous />);
    await userEvent.click(
      screen.getByRole('button', { name: 'Account: Guest' })
    );
    await userEvent.click(screen.getByRole('menuitem', { name: 'Sign in' }));
    expect(navigate).toHaveBeenCalledWith({
      to: '/login',
      search: { redirect: undefined },
    });
  });

  it('reloads into login after a logout that removed the menu', async () => {
    const api = createAuthApiMock({
      logout: vi.fn().mockResolvedValue(undefined),
    });
    renderMenu(<SidebarUserMenu username="Ada" />, api);
    await userEvent.click(screen.getByRole('button', { name: 'Account: Ada' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Log out' }));

    await vi.waitFor(() =>
      expect(redirectToLoginWithReload).toHaveBeenCalledOnce()
    );
    expect(api.logout).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'Account: Ada' })).toBeNull();
  });

  it('opens as the account another tab signed in instead of logging it out', async () => {
    const stored = JSON.stringify({
      state: { user: { id: 'user-2' }, isAuthenticated: true },
    });
    localStorage.setItem(AUTH_STORAGE_KEY, stored);
    const api = createAuthApiMock();
    renderMenu(<SidebarUserMenu username="Ada" />, api);
    await userEvent.click(screen.getByRole('button', { name: 'Account: Ada' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Log out' }));

    expect(reloadApp).toHaveBeenCalledOnce();
    expect(api.logout).not.toHaveBeenCalled();
    expect(redirectToLoginWithReload).not.toHaveBeenCalled();
    expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe(stored);
  });
});

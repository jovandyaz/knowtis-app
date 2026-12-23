import type { ReactNode } from 'react';

import {
  clearAnonymousSession,
  persistAnonymousMarker,
} from '@/auth/anonymous-identity';
import i18n from '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { ApiClientError } from '@knowtis/api-client';

import { createAuthApiMock, createAuthWrapper } from '../test/auth-harness';
import { LoginPage } from './LoginPage';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => (
    <a href={to}>{children}</a>
  ),
  useNavigate: () => vi.fn(),
  useSearch: () => ({ redirect: undefined }),
}));

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

afterEach(clearAnonymousSession);

async function submitLoginFailingWith(failure: Error) {
  const api = createAuthApiMock({ login: vi.fn().mockRejectedValue(failure) });
  render(<LoginPage />, { wrapper: createAuthWrapper(api) });
  await userEvent.type(screen.getByLabelText('Email'), 'jane@knowtis.app');
  await userEvent.type(screen.getByLabelText('Password'), 'Str0ng!pass');
  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  return api;
}

describe('LoginPage', () => {
  it.each([
    [
      'the notes could not move',
      new ApiClientError('Internal server error', 503),
    ],
    ['the server did not answer', new ApiClientError('signal timed out', 0)],
    [
      'the guest could not be refreshed',
      new Error('The stored session could not be checked'),
    ],
  ])(
    'asks to try again, without retrying itself, when %s',
    async (_label, failure) => {
      const api = await submitLoginFailingWith(failure);

      expect(await screen.findByRole('alert')).toHaveTextContent(
        /^We couldn't sign you in. Try again in a moment.$/
      );
      expect(api.login).toHaveBeenCalledTimes(1);
    }
  );

  it('tells a guest that the notes are safe', async () => {
    persistAnonymousMarker('guest-1');

    await submitLoginFailingWith(
      new ApiClientError('Internal server error', 503)
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "We couldn't sign you in. Your notes are safe. Try again in a moment."
    );
  });

  it('shows why the API refused the credentials', async () => {
    await submitLoginFailingWith(
      new ApiClientError('Invalid credentials', 401, 'INVALID_CREDENTIALS')
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Invalid credentials'
    );
  });
});

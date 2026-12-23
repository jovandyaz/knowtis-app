import { afterEach, describe, expect, it, vi } from 'vitest';

import { redirectToLoginWithReload } from './redirect-to-login';

describe('redirectToLoginWithReload', () => {
  const originalLocation = window.location;

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: originalLocation,
    });
    vi.restoreAllMocks();
  });

  it('replaces the page with the login route, so Back cannot restore its session', () => {
    const replace = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { replace },
    });

    redirectToLoginWithReload();

    expect(replace).toHaveBeenCalledWith('/login');
  });
});

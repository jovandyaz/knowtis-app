import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isNativeApp } from './platform';
import { needsRefreshOnResume, onAppResume } from './use-app-resume';

const app = vi.hoisted(() => ({
  listeners: new Map<string, () => void>(),
  remove: vi.fn(),
  addListener: vi.fn(),
}));

vi.mock('@capacitor/app', () => ({
  App: { addListener: app.addListener },
}));

vi.mock('./platform', () => ({ isNativeApp: vi.fn() }));

const MINUTE_MS = 60_000;

function tokenExpiringAt(expiresAtMs: number): string {
  const payload = btoa(JSON.stringify({ exp: Math.floor(expiresAtMs / 1000) }));
  return `header.${payload}.signature`;
}

beforeEach(() => {
  app.addListener.mockImplementation((event: string, listener: () => void) => {
    app.listeners.set(event, listener);
    return Promise.resolve({ remove: app.remove });
  });
});

afterEach(() => {
  app.listeners.clear();
  vi.resetAllMocks();
});

describe('onAppResume', () => {
  it('calls the listener each time the native app comes back to the foreground', () => {
    vi.mocked(isNativeApp).mockReturnValue(true);
    const listener = vi.fn();

    onAppResume(listener);
    app.listeners.get('resume')?.();
    app.listeners.get('resume')?.();

    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('removes the plugin listener when unsubscribed', async () => {
    vi.mocked(isNativeApp).mockReturnValue(true);

    const stop = onAppResume(vi.fn());
    stop();

    await vi.waitFor(() => expect(app.remove).toHaveBeenCalledOnce());
  });

  it('does nothing on the web, where the tab becoming visible is not a resume', () => {
    vi.mocked(isNativeApp).mockReturnValue(false);
    const listener = vi.fn();

    const stop = onAppResume(listener);
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    document.dispatchEvent(new Event('visibilitychange'));
    stop();

    expect(app.addListener).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('needsRefreshOnResume', () => {
  it('asks for a refresh once the token has expired', () => {
    expect(needsRefreshOnResume(tokenExpiringAt(Date.now() - MINUTE_MS))).toBe(
      true
    );
  });

  it('asks for a refresh within the margin the session manager refreshes at', () => {
    expect(needsRefreshOnResume(tokenExpiringAt(Date.now() + 30_000))).toBe(
      true
    );
  });

  it('keeps a token with time left', () => {
    expect(
      needsRefreshOnResume(tokenExpiringAt(Date.now() + 10 * MINUTE_MS))
    ).toBe(false);
  });

  it.each([null, '', 'opaque-token'])(
    'leaves a token it cannot date (%s) to the server',
    (token) => {
      expect(needsRefreshOnResume(token)).toBe(false);
    }
  );
});

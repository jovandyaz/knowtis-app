import { act, renderHook } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useCopyLink } from './useCopyLink';

const capacitor = vi.hoisted(() => ({ isNativePlatform: vi.fn() }));

vi.mock('@capacitor/core', () => ({ Capacitor: capacitor }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const SHARED_PAGE = '/s/tok?view=1#heading';

describe('useCopyLink', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capacitor.isNativePlatform.mockReturnValue(false);
    userEvent.setup();
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('reports a copied link through its state, leaving feedback to the consumer', async () => {
    const writeText = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockResolvedValue(undefined);
    const { result } = renderHook(() => useCopyLink());

    await act(() => result.current.copy());

    expect(writeText).toHaveBeenCalledWith(window.location.href);
    expect(result.current.copied).toBe(true);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('copies the page on its own origin in the browser', async () => {
    window.history.replaceState(null, '', SHARED_PAGE);
    const writeText = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockResolvedValue(undefined);
    const { result } = renderHook(() => useCopyLink());

    await act(() => result.current.copy());

    expect(writeText).toHaveBeenCalledWith(
      `${window.location.origin}${SHARED_PAGE}`
    );
  });

  it('copies the page on the public web origin from the iOS app', async () => {
    capacitor.isNativePlatform.mockReturnValue(true);
    window.history.replaceState(null, '', SHARED_PAGE);
    const writeText = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockResolvedValue(undefined);
    const { result } = renderHook(() => useCopyLink());

    await act(() => result.current.copy());

    expect(writeText).toHaveBeenCalledWith(`https://knowtis.app${SHARED_PAGE}`);
  });

  it('keeps the copied state for the full window after a repeat copy', async () => {
    vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { result } = renderHook(() => useCopyLink());

      await act(() => result.current.copy());
      act(() => vi.advanceTimersByTime(1500));
      await act(() => result.current.copy());
      act(() => vi.advanceTimersByTime(1000));

      expect(result.current.copied).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a refused copy with an error toast and no copied state', async () => {
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
      new Error('denied')
    );
    const { result } = renderHook(() => useCopyLink());

    await act(() => result.current.copy());

    expect(result.current.copied).toBe(false);
    expect(toast.error).toHaveBeenCalledWith('errors.somethingWentWrong');
  });
});

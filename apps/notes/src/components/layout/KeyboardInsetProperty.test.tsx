import { useNativeKeyboardHeight } from '@/native/keyboard-height';
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KeyboardInsetProperty } from './KeyboardInsetProperty';

vi.mock('@/native/keyboard-height', () => ({
  useNativeKeyboardHeight: vi.fn(),
}));

const INSET_VAR = '--app-keyboard-inset';
const LAYOUT_HEIGHT = 874;
const KEYBOARD_HEIGHT = 328;

function publishedInset() {
  return document.documentElement.style.getPropertyValue(INSET_VAR);
}

beforeEach(() => {
  vi.mocked(useNativeKeyboardHeight).mockReturnValue(0);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  Reflect.deleteProperty(document.documentElement, 'clientHeight');
  document.documentElement.style.removeProperty(INSET_VAR);
});

describe('KeyboardInsetProperty', () => {
  it('publishes nothing while no keyboard is up', () => {
    render(<KeyboardInsetProperty />);

    expect(publishedInset()).toBe('');
  });

  it('publishes the iOS keyboard the plugin reports', () => {
    vi.mocked(useNativeKeyboardHeight).mockReturnValue(KEYBOARD_HEIGHT);

    render(<KeyboardInsetProperty />);

    expect(publishedInset()).toBe(`${KEYBOARD_HEIGHT}px`);
  });

  it('leaves a browser keyboard to the browser', () => {
    const viewport = Object.assign(new EventTarget(), {
      height: LAYOUT_HEIGHT,
      offsetTop: 0,
      scale: 1,
    });
    vi.stubGlobal('visualViewport', viewport);
    Object.defineProperty(document.documentElement, 'clientHeight', {
      configurable: true,
      value: LAYOUT_HEIGHT,
    });
    render(<KeyboardInsetProperty />);

    act(() => {
      viewport.height = LAYOUT_HEIGHT - KEYBOARD_HEIGHT;
      viewport.dispatchEvent(new Event('resize'));
    });

    expect(publishedInset()).toBe('');
  });

  it('withdraws the inset once the keyboard is dismissed', () => {
    vi.mocked(useNativeKeyboardHeight).mockReturnValue(KEYBOARD_HEIGHT);
    const { rerender } = render(<KeyboardInsetProperty />);

    vi.mocked(useNativeKeyboardHeight).mockReturnValue(0);
    rerender(<KeyboardInsetProperty />);

    expect(publishedInset()).toBe('');
  });

  it('withdraws the inset when it unmounts', () => {
    vi.mocked(useNativeKeyboardHeight).mockReturnValue(KEYBOARD_HEIGHT);
    const { unmount } = render(<KeyboardInsetProperty />);

    unmount();

    expect(publishedInset()).toBe('');
  });
});

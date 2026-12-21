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

class FakeVisualViewport extends EventTarget {
  height = LAYOUT_HEIGHT;
  offsetTop = 0;
  scale = 1;

  resize(height: number) {
    this.height = height;
    this.dispatchEvent(new Event('resize'));
  }
}

let viewport: FakeVisualViewport;

function publishedInset() {
  return document.documentElement.style.getPropertyValue(INSET_VAR);
}

beforeEach(() => {
  viewport = new FakeVisualViewport();
  vi.stubGlobal('visualViewport', viewport);
  Object.defineProperty(document.documentElement, 'clientHeight', {
    configurable: true,
    value: LAYOUT_HEIGHT,
  });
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

  it('publishes a browser keyboard the visual viewport reports', () => {
    render(<KeyboardInsetProperty />);

    act(() => viewport.resize(LAYOUT_HEIGHT - KEYBOARD_HEIGHT));

    expect(publishedInset()).toBe(`${KEYBOARD_HEIGHT}px`);
  });

  it('never adds the two reports of the same keyboard together', () => {
    vi.mocked(useNativeKeyboardHeight).mockReturnValue(KEYBOARD_HEIGHT);
    render(<KeyboardInsetProperty />);

    act(() => viewport.resize(LAYOUT_HEIGHT - KEYBOARD_HEIGHT));

    expect(publishedInset()).toBe(`${KEYBOARD_HEIGHT}px`);
  });

  it('withdraws the inset once the keyboard is dismissed', () => {
    render(<KeyboardInsetProperty />);
    act(() => viewport.resize(LAYOUT_HEIGHT - KEYBOARD_HEIGHT));

    act(() => viewport.resize(LAYOUT_HEIGHT));

    expect(publishedInset()).toBe('');
  });

  it('withdraws the inset when it unmounts', () => {
    vi.mocked(useNativeKeyboardHeight).mockReturnValue(KEYBOARD_HEIGHT);
    const { unmount } = render(<KeyboardInsetProperty />);

    unmount();

    expect(publishedInset()).toBe('');
  });
});

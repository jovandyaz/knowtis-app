import { useNativeKeyboardHeight } from '@/native/keyboard-height';
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthPageLayout } from './AuthPageLayout';

vi.mock('@/native/keyboard-height', () => ({
  useNativeKeyboardHeight: vi.fn(),
}));

const LAYOUT_HEIGHT = 874;
const KEYBOARD_HEIGHT = 328;
const KEYBOARD_TOP = LAYOUT_HEIGHT - KEYBOARD_HEIGHT;
const ZOOMED_INNER_HEIGHT = 765;

function page() {
  return (
    <AuthPageLayout>
      <form>
        <input aria-label="Email" />
        <input aria-label="Password" />
        <button type="submit">Sign in</button>
      </form>
    </AuthPageLayout>
  );
}

function focusField(name: string, bottom: number) {
  const field = screen.getByRole('textbox', { name });
  vi.spyOn(field, 'getBoundingClientRect').mockReturnValue(
    DOMRect.fromRect({ y: bottom - 40, height: 40, width: 300 })
  );
  const scrollIntoView = vi.fn();
  field.scrollIntoView = scrollIntoView;
  field.focus();
  return scrollIntoView;
}

beforeEach(() => {
  vi.stubGlobal('innerHeight', ZOOMED_INNER_HEIGHT);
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
});

describe('AuthPageLayout', () => {
  it('lets the form scroll clear of an on-screen keyboard', () => {
    const { container } = render(page());

    expect(container.firstElementChild).toHaveClass(
      'min-h-screen',
      'pb-[calc(1rem+var(--app-keyboard-inset,0px))]'
    );
  });

  it('brings a focused field the iOS keyboard covers back into view', () => {
    const { rerender } = render(page());
    const scrollIntoView = focusField('Password', KEYBOARD_TOP + 150);

    vi.mocked(useNativeKeyboardHeight).mockReturnValue(KEYBOARD_HEIGHT);
    rerender(page());

    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
  });

  it('leaves a focused field that stays above the keyboard where it is', () => {
    const { rerender } = render(page());
    const scrollIntoView = focusField('Email', KEYBOARD_TOP - 100);

    vi.mocked(useNativeKeyboardHeight).mockReturnValue(KEYBOARD_HEIGHT);
    rerender(page());

    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('leaves the page alone when the keyboard goes away', () => {
    vi.mocked(useNativeKeyboardHeight).mockReturnValue(KEYBOARD_HEIGHT);
    const { rerender } = render(page());
    const scrollIntoView = focusField('Password', KEYBOARD_TOP + 150);

    vi.mocked(useNativeKeyboardHeight).mockReturnValue(0);
    rerender(page());

    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});

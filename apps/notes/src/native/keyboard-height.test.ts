import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useNativeKeyboardHeight } from './keyboard-height';
import { nativePlatform } from './platform';

type KeyboardEvent = 'keyboardWillShow' | 'keyboardWillHide';
type Listener = (info?: { keyboardHeight: number }) => void;

const keyboard = vi.hoisted(() => ({
  listeners: new Map<string, Listener>(),
  remove: vi.fn(),
  addListener: vi.fn(),
}));

vi.mock('@capacitor/keyboard', () => ({
  Keyboard: { addListener: keyboard.addListener },
}));

vi.mock('./platform', () => ({ nativePlatform: vi.fn() }));

const KEYBOARD_HEIGHT = 328;
const PLUGIN_EVENTS = 2;

function emit(event: KeyboardEvent, keyboardHeight?: number) {
  act(() =>
    keyboard.listeners.get(event)?.(
      keyboardHeight === undefined ? undefined : { keyboardHeight }
    )
  );
}

beforeEach(() => {
  keyboard.addListener.mockImplementation(
    (event: KeyboardEvent, listener: Listener) => {
      keyboard.listeners.set(event, listener);
      return Promise.resolve({ remove: keyboard.remove });
    }
  );
});

afterEach(async () => {
  cleanup();
  await Promise.resolve();
  keyboard.listeners.clear();
  vi.resetAllMocks();
});

describe('useNativeKeyboardHeight', () => {
  it('reports the iOS keyboard height as soon as it starts to show', () => {
    vi.mocked(nativePlatform).mockReturnValue('ios');
    const { result } = renderHook(() => useNativeKeyboardHeight());

    emit('keyboardWillShow', KEYBOARD_HEIGHT);

    expect(result.current).toBe(KEYBOARD_HEIGHT);
  });

  it('drops to zero as soon as the iOS keyboard starts to hide', () => {
    vi.mocked(nativePlatform).mockReturnValue('ios');
    const { result } = renderHook(() => useNativeKeyboardHeight());

    emit('keyboardWillShow', KEYBOARD_HEIGHT);
    emit('keyboardWillHide');

    expect(result.current).toBe(0);
  });

  it('shares one pair of plugin listeners between every reader', () => {
    vi.mocked(nativePlatform).mockReturnValue('ios');
    const first = renderHook(() => useNativeKeyboardHeight());
    const second = renderHook(() => useNativeKeyboardHeight());

    emit('keyboardWillShow', KEYBOARD_HEIGHT);

    expect(keyboard.addListener).toHaveBeenCalledTimes(PLUGIN_EVENTS);
    expect(first.result.current).toBe(KEYBOARD_HEIGHT);
    expect(second.result.current).toBe(KEYBOARD_HEIGHT);
  });

  it('removes the plugin listeners once the last reader unmounts', async () => {
    vi.mocked(nativePlatform).mockReturnValue('ios');
    const first = renderHook(() => useNativeKeyboardHeight());
    const second = renderHook(() => useNativeKeyboardHeight());

    first.unmount();
    expect(keyboard.remove).not.toHaveBeenCalled();
    second.unmount();

    await vi.waitFor(() =>
      expect(keyboard.remove).toHaveBeenCalledTimes(PLUGIN_EVENTS)
    );
  });

  it('starts a later reader from zero rather than a keyboard nobody tracked', () => {
    vi.mocked(nativePlatform).mockReturnValue('ios');
    const first = renderHook(() => useNativeKeyboardHeight());
    emit('keyboardWillShow', KEYBOARD_HEIGHT);
    first.unmount();

    const { result } = renderHook(() => useNativeKeyboardHeight());

    expect(result.current).toBe(0);
  });

  it.each([null, 'android'] as const)(
    'leaves the keyboard to the web view on %s',
    (platform) => {
      vi.mocked(nativePlatform).mockReturnValue(platform);
      const { result } = renderHook(() => useNativeKeyboardHeight());

      expect(keyboard.addListener).not.toHaveBeenCalled();
      expect(result.current).toBe(0);
    }
  );
});

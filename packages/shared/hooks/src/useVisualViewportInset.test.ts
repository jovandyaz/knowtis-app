import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useVisualViewportInset } from './useVisualViewportInset';

const LAYOUT_HEIGHT = 874;
const KEYBOARD_HEIGHT = 328;

class FakeVisualViewport extends EventTarget {
  height = LAYOUT_HEIGHT;
  offsetTop = 0;
  scale = 1;

  update(
    next: Partial<Pick<FakeVisualViewport, 'height' | 'offsetTop' | 'scale'>>,
    event: 'resize' | 'scroll'
  ) {
    Object.assign(this, next);
    this.dispatchEvent(new Event(event));
  }
}

let viewport: FakeVisualViewport;

beforeEach(() => {
  viewport = new FakeVisualViewport();
  vi.stubGlobal('visualViewport', viewport);
  Object.defineProperty(document.documentElement, 'clientHeight', {
    configurable: true,
    value: LAYOUT_HEIGHT,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document.documentElement, 'clientHeight');
});

describe('useVisualViewportInset', () => {
  it('is zero while the visual viewport fills the layout viewport', () => {
    const { result } = renderHook(() => useVisualViewportInset());

    expect(result.current).toBe(0);
  });

  it('reports the height a keyboard takes from the bottom of the layout viewport', () => {
    const { result } = renderHook(() => useVisualViewportInset());

    act(() =>
      viewport.update({ height: LAYOUT_HEIGHT - KEYBOARD_HEIGHT }, 'resize')
    );

    expect(result.current).toBe(KEYBOARD_HEIGHT);
  });

  it('follows the visual viewport when the browser pans it to reveal the caret', () => {
    const panned = 120;
    const { result } = renderHook(() => useVisualViewportInset());

    act(() =>
      viewport.update({ height: LAYOUT_HEIGHT - KEYBOARD_HEIGHT }, 'resize')
    );
    act(() => viewport.update({ offsetTop: panned }, 'scroll'));

    expect(result.current).toBe(KEYBOARD_HEIGHT - panned);
  });

  it('returns to zero when the keyboard is dismissed', () => {
    const { result } = renderHook(() => useVisualViewportInset());

    act(() =>
      viewport.update({ height: LAYOUT_HEIGHT - KEYBOARD_HEIGHT }, 'resize')
    );
    act(() => viewport.update({ height: LAYOUT_HEIGHT }, 'resize'));

    expect(result.current).toBe(0);
  });

  it('ignores a pinch zoom, which shrinks the visual viewport without a keyboard', () => {
    const { result } = renderHook(() => useVisualViewportInset());

    act(() =>
      viewport.update(
        { height: LAYOUT_HEIGHT / 2, offsetTop: 40, scale: 2 },
        'resize'
      )
    );

    expect(result.current).toBe(0);
  });

  it('ignores a sub-pixel gap left by fractional device scaling', () => {
    const { result } = renderHook(() => useVisualViewportInset());

    act(() => viewport.update({ height: LAYOUT_HEIGHT - 0.6 }, 'resize'));

    expect(result.current).toBe(0);
  });

  it('stops listening once unmounted', () => {
    const removeListener = vi.spyOn(viewport, 'removeEventListener');
    const { unmount } = renderHook(() => useVisualViewportInset());

    unmount();

    expect(removeListener).toHaveBeenCalledWith('resize', expect.any(Function));
    expect(removeListener).toHaveBeenCalledWith('scroll', expect.any(Function));
  });

  it('is zero where the browser has no visual viewport', () => {
    vi.stubGlobal('visualViewport', null);

    const { result } = renderHook(() => useVisualViewportInset());

    expect(result.current).toBe(0);
  });
});

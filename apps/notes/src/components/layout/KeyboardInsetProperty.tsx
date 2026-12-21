import { useLayoutEffect } from 'react';

import { useKeyboardInset } from '@/hooks/useKeyboardInset';

const APP_KEYBOARD_INSET_VAR = '--app-keyboard-inset';

/**
 * Publishes the height an on-screen keyboard covers as `--app-keyboard-inset`
 * so the app shell and the mobile editor toolbar can sit above it. A render-less
 * leaf, so a keyboard animation re-renders nothing else.
 */
export function KeyboardInsetProperty(): null {
  const inset = useKeyboardInset();

  useLayoutEffect(() => {
    if (inset === 0) {
      return;
    }
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty(APP_KEYBOARD_INSET_VAR, `${inset}px`);
    return () => {
      rootStyle.removeProperty(APP_KEYBOARD_INSET_VAR);
    };
  }, [inset]);

  return null;
}

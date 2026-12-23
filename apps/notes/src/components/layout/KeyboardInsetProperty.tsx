import { useLayoutEffect } from 'react';

import { useNativeKeyboardHeight } from '@/native/keyboard-height';

const APP_KEYBOARD_INSET_VAR = '--app-keyboard-inset';

export function KeyboardInsetProperty(): null {
  const inset = useNativeKeyboardHeight();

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

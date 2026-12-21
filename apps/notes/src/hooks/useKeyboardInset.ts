import { useNativeKeyboardHeight } from '@/native/keyboard-height';

import { useVisualViewportInset } from '@knowtis/shared-hooks';

/** Height an on-screen keyboard covers at the bottom of the layout viewport. */
export function useKeyboardInset(): number {
  const viewportInset = useVisualViewportInset();
  // The iOS Keyboard plugin unhooks WebKit from the keyboard, so in the app the
  // visual viewport never shrinks and only the plugin knows the height.
  const nativeInset = useNativeKeyboardHeight();
  return Math.max(viewportInset, nativeInset);
}

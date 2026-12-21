import { useSyncExternalStore } from 'react';

import { Keyboard } from '@capacitor/keyboard';

import { nativePlatform } from './platform';

let keyboardHeight = 0;
const readers = new Set<() => void>();
let stopListening: (() => void) | undefined;

function publish(height: number) {
  keyboardHeight = height;
  for (const reader of readers) {
    reader();
  }
}

function listenToPlugin(): () => void {
  const handles = [
    Keyboard.addListener('keyboardWillShow', (info) =>
      publish(info.keyboardHeight)
    ),
    Keyboard.addListener('keyboardWillHide', () => publish(0)),
  ];
  return () => {
    for (const handle of handles) {
      void handle.then((listener) => listener.remove());
    }
  };
}

function subscribe(reader: () => void): () => void {
  // Only the iOS app runs the plugin with `resize: 'none'`; elsewhere the web
  // view reports the keyboard through the visual viewport, and counting it
  // here as well would double it.
  if (nativePlatform() !== 'ios') {
    return () => {};
  }
  readers.add(reader);
  stopListening ??= listenToPlugin();
  return () => {
    readers.delete(reader);
    if (readers.size === 0) {
      stopListening?.();
      stopListening = undefined;
      keyboardHeight = 0;
    }
  };
}

function getSnapshot(): number {
  return keyboardHeight;
}

function getServerSnapshot(): number {
  return 0;
}

/**
 * Height of the iOS keyboard, as the Keyboard plugin reports it. One pair of
 * plugin listeners serves every reader, so all of them update in one render.
 */
export function useNativeKeyboardHeight(): number {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

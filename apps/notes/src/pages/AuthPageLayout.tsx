import { useEffect, useRef, type ReactNode } from 'react';

import { useNativeKeyboardHeight } from '@/native/keyboard-height';

import { Card } from '@knowtis/design-system';

import { KnowtisLogo } from '../components/layout/KnowtisLogo';

interface AuthPageLayoutProps {
  children: ReactNode;
}

export function AuthPageLayout({ children }: AuthPageLayoutProps) {
  const pageRef = useRef<HTMLDivElement>(null);
  const keyboardHeight = useNativeKeyboardHeight();

  useEffect(() => {
    const field = document.activeElement;
    if (
      keyboardHeight === 0 ||
      !(field instanceof HTMLElement) ||
      !pageRef.current?.contains(field)
    ) {
      return;
    }
    const keyboardTop = document.documentElement.clientHeight - keyboardHeight;
    if (field.getBoundingClientRect().bottom > keyboardTop) {
      field.scrollIntoView({ block: 'center' });
    }
  }, [keyboardHeight]);

  return (
    <div
      ref={pageRef}
      className="flex min-h-screen flex-col items-center justify-center p-4 pb-[calc(1rem+var(--app-keyboard-inset,0px))]"
    >
      <KnowtisLogo className="mb-8 h-10 w-auto text-primary" />
      <Card className="w-full max-w-md border-border/50 bg-card/95 backdrop-blur-sm">
        {children}
      </Card>
    </div>
  );
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { shareableUrl } from '@/lib/shareable-url';
import { toast } from 'sonner';

export function useCopyLink() {
  const { t } = useTranslation('common');
  const [copied, setCopied] = useState(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout>>(null);

  useEffect(() => {
    return () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }
    };
  }, []);

  const copy = useCallback(async () => {
    try {
      const { pathname, search, hash } = window.location;
      await navigator.clipboard.writeText(
        shareableUrl(`${pathname}${search}${hash}`)
      );
      setCopied(true);
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }
      timeoutRef.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error(t('errors.somethingWentWrong'));
    }
  }, [t]);

  return { copied, copy };
}

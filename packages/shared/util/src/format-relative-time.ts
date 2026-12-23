import type { Locale } from 'date-fns';
import { differenceInDays } from 'date-fns/differenceInDays';
import { format } from 'date-fns/format';
import { formatDistanceToNow } from 'date-fns/formatDistanceToNow';
import { enUS } from 'date-fns/locale/en-US';
import { es } from 'date-fns/locale/es';

const LOCALE_MAP: Record<string, Locale> = { es, en: enUS };

function getDateFnsLocale(locale: string): Locale {
  return LOCALE_MAP[locale.split('-')[0]] ?? enUS;
}

export function formatRelativeTime(date: Date, locale: string): string {
  const dateFnsLocale = getDateFnsLocale(locale);
  const days = differenceInDays(new Date(), date);

  if (days < 7) {
    return formatDistanceToNow(date, {
      addSuffix: true,
      locale: dateFnsLocale,
    });
  }

  return format(date, 'MMM d', { locale: dateFnsLocale });
}

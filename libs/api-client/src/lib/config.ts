import {
  DEFAULT_LOCALE,
  I18N_STORAGE_KEY,
  safeLocalStorage,
} from '@knowtis/shared-util';

export interface ApiClientConfig {
  baseUrl: string;
  localeProvider?: () => string;
}

function resolveApiBaseUrl(): string {
  const configured = import.meta.env['VITE_API_URL'] as string | undefined;
  if (configured) {
    return configured;
  }
  if (import.meta.env.DEV) {
    return 'http://localhost:3333/api/v1';
  }
  throw new Error('VITE_API_URL must be set outside development');
}

export const DEFAULT_API_CONFIG: ApiClientConfig = {
  baseUrl: resolveApiBaseUrl(),
  localeProvider: () =>
    typeof window !== 'undefined'
      ? safeLocalStorage.getItem(I18N_STORAGE_KEY) || DEFAULT_LOCALE
      : DEFAULT_LOCALE,
};

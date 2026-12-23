import { DEFAULT_LOCALE, I18N_STORAGE_KEY } from '@knowtis/shared-util';

export interface ApiClientConfig {
  baseUrl: string;
  timeout?: number;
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
  timeout: 30000,
  localeProvider: () =>
    typeof window !== 'undefined'
      ? localStorage.getItem(I18N_STORAGE_KEY) || DEFAULT_LOCALE
      : DEFAULT_LOCALE,
};

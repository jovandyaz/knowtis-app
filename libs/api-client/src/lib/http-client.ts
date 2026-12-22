import {
  ANONYMOUS_NOTE_LIMIT_CODE,
  EMAIL_NOT_VERIFIED_CODE,
} from '@knowtis/shared-types';
import { DEFAULT_LOCALE, logger } from '@knowtis/shared-util';

import { DEFAULT_API_CONFIG, type ApiClientConfig } from './config';
import { parseRetryAfterMs, RETRY_AFTER_HEADER } from './retry-after';

type RequestMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

interface RequestOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  skipAuth?: boolean;
  keepalive?: boolean;
}

export interface FieldError {
  field: string;
  message: string;
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly errors: FieldError[] | undefined;
  /**
   * How long the server asked the caller to wait before retrying, in ms, or
   * undefined when it gave no usable guidance. Set from `Retry-After`, so it
   * is not specific to any one endpoint or status.
   */
  readonly retryAfterMs: number | undefined;
  /**
   * The machine-readable specifics the server attached to `code`, such as the
   * `reason` of a refusal, or undefined when the error body carried none.
   */
  readonly details: Record<string, unknown> | undefined;

  constructor(
    message: string,
    status: number,
    code?: string,
    errors?: FieldError[],
    retryAfterMs?: number,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.errors = errors;
    this.retryAfterMs = retryAfterMs;
    this.details = details;
  }

  static isApiClientError(error: unknown): error is ApiClientError {
    return error instanceof ApiClientError;
  }
}

/**
 * The wait the server named on this failure, in ms, or undefined when it named
 * none or the failure did not come from the API. Callers fall back to their own
 * window rather than retrying immediately.
 */
export function retryAfterMsOf(error: unknown): number | undefined {
  return ApiClientError.isApiClientError(error)
    ? error.retryAfterMs
    : undefined;
}

const EMAIL_NOT_VERIFIED_STATUS = 403;
const ANONYMOUS_NOTE_LIMIT_STATUS = 403;
const CLIENT_ERROR_STATUS_MIN = 400;
const SERVER_ERROR_STATUS_MIN = 500;

function errorDetailsOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;
}

/**
 * True when the API rejected the request itself (4xx). An immediate retry
 * would not help: this API answers the same request with the same 4xx, and its
 * 429 comes from a 60 s throttle window that a 1 s retry cannot clear. A
 * timeout or network failure arrives as status 0, so it is not a client error.
 */
export function isClientError(error: unknown): boolean {
  return (
    ApiClientError.isApiClientError(error) &&
    error.status >= CLIENT_ERROR_STATUS_MIN &&
    error.status < SERVER_ERROR_STATUS_MIN
  );
}

/**
 * True when the API refused an action because the account's email is still
 * unverified, so the caller can offer verification instead of a dead error.
 */
export function isEmailNotVerifiedError(error: unknown): boolean {
  return (
    ApiClientError.isApiClientError(error) &&
    error.status === EMAIL_NOT_VERIFIED_STATUS &&
    error.code === EMAIL_NOT_VERIFIED_CODE
  );
}

/**
 * True when the API refused a create or restore with 403 because a guest
 * already holds the most notes a guest may, so the caller can offer an
 * account instead.
 */
export function isAnonymousNoteLimitError(error: unknown): boolean {
  return (
    ApiClientError.isApiClientError(error) &&
    error.status === ANONYMOUS_NOTE_LIMIT_STATUS &&
    error.code === ANONYMOUS_NOTE_LIMIT_CODE
  );
}

/**
 * Resolves the new access token, or null when the refresh credential was
 * rejected and the session is unrecoverable. A transient failure (server down,
 * network, throttle) must throw instead — the client then fails the original
 * request with that error and leaves the session for a later retry.
 */
type TokenRefreshCallback = () => Promise<string | null>;

export interface TokenProvider {
  getAccessToken(): string | null;
  clearTokens(): void;
}

export interface IHttpClient {
  setTokenProvider(provider: TokenProvider): void;
  setRefreshTokenCallback(callback: TokenRefreshCallback): void;
  setDefaultHeaders(headers: Record<string, string>): void;
  request<T>(
    method: RequestMethod,
    endpoint: string,
    data?: unknown,
    options?: RequestOptions
  ): Promise<T>;
  get<T>(endpoint: string, options?: RequestOptions): Promise<T>;
  post<T>(
    endpoint: string,
    data?: unknown,
    options?: RequestOptions
  ): Promise<T>;
  put<T>(
    endpoint: string,
    data?: unknown,
    options?: RequestOptions
  ): Promise<T>;
  patch<T>(
    endpoint: string,
    data?: unknown,
    options?: RequestOptions
  ): Promise<T>;
  delete<T>(endpoint: string, options?: RequestOptions): Promise<T>;
}

export class HttpClient implements IHttpClient {
  private config: ApiClientConfig;
  private refreshTokenCallback?: TokenRefreshCallback;
  private tokenProvider: TokenProvider = {
    getAccessToken: () => null,
    clearTokens: () => {},
  };
  private isRefreshing = false;
  private refreshPromise: Promise<string | null> | null = null;
  private defaultHeaders: Record<string, string> = {};

  constructor(config: Partial<ApiClientConfig> = {}) {
    this.config = { ...DEFAULT_API_CONFIG, ...config };
  }

  setTokenProvider(provider: TokenProvider): void {
    this.tokenProvider = provider;
  }

  setRefreshTokenCallback(callback: TokenRefreshCallback): void {
    this.refreshTokenCallback = callback;
  }

  setDefaultHeaders(headers: Record<string, string>): void {
    this.defaultHeaders = { ...headers };
  }

  private handleAuthFailure(): void {
    this.tokenProvider.clearTokens();
  }

  async request<T>(
    method: RequestMethod,
    endpoint: string,
    data?: unknown,
    options: RequestOptions = {}
  ): Promise<T> {
    const url = `${this.config.baseUrl}${endpoint}`;
    const locale = this.config.localeProvider
      ? this.config.localeProvider()
      : DEFAULT_LOCALE;
    const isFormData =
      typeof FormData !== 'undefined' && data instanceof FormData;
    const headers: Record<string, string> = {
      ...(!isFormData && { 'Content-Type': 'application/json' }),
      'Accept-Language': locale,
      ...this.defaultHeaders,
      ...options.headers,
    };

    if (!options.skipAuth) {
      const token = this.tokenProvider.getAccessToken();
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
    }

    const fetchOptions: RequestInit = {
      method,
      headers,
      signal: options.signal ?? null,
      credentials: 'include',
      ...(options.keepalive && { keepalive: true }),
    };

    if (data && method !== 'GET') {
      fetchOptions.body = isFormData ? data : JSON.stringify(data);
    }

    try {
      let response = await fetch(url, fetchOptions);

      if (response.status === 401 && !options.skipAuth) {
        if (this.refreshTokenCallback) {
          const newToken = await this.handleTokenRefresh();
          if (newToken) {
            headers['Authorization'] = `Bearer ${newToken}`;
            response = await fetch(url, { ...fetchOptions, headers });
          } else {
            this.handleAuthFailure();
            throw new ApiClientError('Unauthorized', 401, 'UNAUTHORIZED');
          }
        } else {
          this.handleAuthFailure();
          throw new ApiClientError('Unauthorized', 401, 'UNAUTHORIZED');
        }

        if (response.status === 401) {
          this.handleAuthFailure();
          throw new ApiClientError('Unauthorized', 401, 'UNAUTHORIZED');
        }
      }

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));

        const message = Array.isArray(errorData.message)
          ? errorData.message.join('. ')
          : errorData.message ||
            `Request failed with status ${response.status}`;

        const fieldErrors: FieldError[] | undefined =
          Array.isArray(errorData.errors) && errorData.errors.length > 0
            ? errorData.errors
            : undefined;

        throw new ApiClientError(
          message,
          response.status,
          errorData.code,
          fieldErrors,
          parseRetryAfterMs(response.headers.get(RETRY_AFTER_HEADER)),
          errorDetailsOf(errorData.details)
        );
      }

      if (response.status === 204) {
        return {} as T;
      }

      return await response.json();
    } catch (error) {
      if (error instanceof ApiClientError) {
        throw error;
      }

      if (error instanceof Error) {
        if (error.name === 'AbortError') {
          throw new ApiClientError('Request was cancelled', 0, 'ABORTED');
        }
        throw new ApiClientError(error.message, 0, 'NETWORK_ERROR');
      }

      throw new ApiClientError('An unexpected error occurred', 0, 'UNKNOWN');
    }
  }

  private async handleTokenRefresh(): Promise<string | null> {
    if (this.isRefreshing && this.refreshPromise) {
      return this.refreshPromise;
    }

    if (!this.refreshTokenCallback) {
      this.isRefreshing = false;
      return null;
    }

    this.isRefreshing = true;
    this.refreshPromise = this.refreshTokenCallback();

    try {
      return await this.refreshPromise;
    } catch (error) {
      logger.error('Token refresh failed', { error, context: 'HttpClient' });
      throw error;
    } finally {
      this.isRefreshing = false;
      this.refreshPromise = null;
    }
  }

  get<T>(endpoint: string, options?: RequestOptions): Promise<T> {
    return this.request<T>('GET', endpoint, undefined, options);
  }

  post<T>(
    endpoint: string,
    data?: unknown,
    options?: RequestOptions
  ): Promise<T> {
    return this.request<T>('POST', endpoint, data, options);
  }

  put<T>(
    endpoint: string,
    data?: unknown,
    options?: RequestOptions
  ): Promise<T> {
    return this.request<T>('PUT', endpoint, data, options);
  }

  patch<T>(
    endpoint: string,
    data?: unknown,
    options?: RequestOptions
  ): Promise<T> {
    return this.request<T>('PATCH', endpoint, data, options);
  }

  delete<T>(endpoint: string, options?: RequestOptions): Promise<T> {
    return this.request<T>('DELETE', endpoint, undefined, options);
  }
}

export const httpClient = new HttpClient();

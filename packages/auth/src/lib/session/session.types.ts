export type SessionClient = 'web' | 'native';

export interface SessionContext {
  readonly userAgent?: string | undefined;
  readonly ipAddress?: string | undefined;
  readonly client?: SessionClient | undefined;
}

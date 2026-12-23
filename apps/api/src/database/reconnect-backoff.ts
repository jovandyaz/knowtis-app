/** Seconds between attempts to reach a lost database. postgres.js waits up to 20 by default and rejects queries meanwhile, so the API would keep failing after the database is back. */
export const RECONNECT_BACKOFF_SECONDS = 1;

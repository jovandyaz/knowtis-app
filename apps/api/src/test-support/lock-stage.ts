import postgres from 'postgres';
import { expect, vi } from 'vitest';

const LOCK_WAIT_TIMEOUT_MS = 5_000;
const LOCK_WAIT_POLL_MS = 10;

type TakeLock = (tx: postgres.TransactionSql) => Promise<unknown>;

export interface HeldLock {
  readonly pid: number;
  untilQueued(count: number): Promise<void>;
  release(): Promise<void>;
}

/** Holds a lock on a connection of its own, so a spec decides who reaches it first instead of racing for it. */
export class LockStage {
  private readonly holder: postgres.Sql;
  private readonly observer: postgres.Sql;

  constructor(databaseUrl: string) {
    this.holder = postgres(databaseUrl, { max: 1 });
    this.observer = postgres(databaseUrl, { max: 1 });
  }

  async hold(take: TakeLock): Promise<HeldLock> {
    const held = Promise.withResolvers<number>();
    const released = Promise.withResolvers<undefined>();
    const holding = this.holder.begin(async (tx) => {
      const [backend] = await tx<{ pid: number }[]>`
        SELECT pg_backend_pid() AS pid`;
      await take(tx);
      held.resolve(backend?.pid ?? 0);
      await released.promise;
    });
    holding.catch(held.reject);
    const pid = await held.promise;
    return {
      pid,
      untilQueued: (count) => this.untilQueued(pid, count),
      release: async () => {
        released.resolve(undefined);
        await holding;
      },
    };
  }

  /**
   * Releases the lock once `first` waits on it and `second` waits behind them,
   * and fails when either never waits, with its own error if it rejected. Only
   * a `second` whose answer needs no lock may skip its wait, with
   * `secondMayAnswerFirst`. Both requests have settled when this returns.
   */
  async overlap<A, B>(
    take: TakeLock,
    first: () => Promise<A>,
    second: () => Promise<B>,
    { secondMayAnswerFirst = false } = {}
  ): Promise<[A, B]> {
    const lock = await this.hold(take);
    const requests: Promise<unknown>[] = [];
    const failures: unknown[] = [];

    const start = <T>(request: () => Promise<T>): Promise<T> => {
      const started = request();
      started.catch((error: unknown) => failures.push(error));
      requests.push(started);
      return started;
    };
    const untilQueued = async (count: number, isMoot = () => false) => {
      await this.untilQueued(
        lock.pid,
        count,
        () => failures.length > 0 || isMoot()
      );
      if (failures.length > 0) {
        throw failures[0];
      }
    };

    try {
      const firstRequest = start(first);
      await untilQueued(1);
      let answered = false;
      const secondRequest = start(async () => {
        const answer = await second();
        answered = true;
        return answer;
      });
      await untilQueued(2, () => secondMayAnswerFirst && answered);
      await lock.release();
      return await Promise.all([firstRequest, secondRequest]);
    } finally {
      await Promise.allSettled([lock.release(), ...requests]);
    }
  }

  async close(): Promise<void> {
    await this.holder.end();
    await this.observer.end();
  }

  private untilQueued(
    pid: number,
    count: number,
    isMoot: () => boolean = () => false
  ): Promise<void> {
    return vi.waitFor(
      async () => {
        if (!isMoot()) {
          expect(await this.countQueuedBehind(pid)).toBe(count);
        }
      },
      { timeout: LOCK_WAIT_TIMEOUT_MS, interval: LOCK_WAIT_POLL_MS }
    );
  }

  private async countQueuedBehind(pid: number): Promise<number> {
    const [row] = await this.observer<{ waiting: number }[]>`
      WITH RECURSIVE queued AS (
        SELECT ${pid}::int AS pid
        UNION
        SELECT activity.pid
        FROM pg_stat_activity activity
        JOIN queued ON queued.pid = ANY(pg_blocking_pids(activity.pid))
      )
      SELECT count(*)::int - 1 AS waiting FROM queued`;
    return row?.waiting ?? 0;
  }
}

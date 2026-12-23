import postgres from 'postgres';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { DB_AVAILABLE } from './database';
import { LockStage } from './lock-stage';

const DATABASE_URL = process.env['DATABASE_URL'] ?? '';
const LOCK_KEY = 7_340_651;

describe.runIf(DB_AVAILABLE)('LockStage.overlap', () => {
  const client = postgres(DATABASE_URL, { max: 5 });
  let stage: LockStage;

  const takeLock = (tx: postgres.TransactionSql) =>
    tx`SELECT pg_advisory_xact_lock(${LOCK_KEY})`;
  const queueFor = async <T>(answer: T): Promise<T> => {
    await client.begin(takeLock);
    return answer;
  };
  const failBeforeQueueing = () =>
    Promise.reject(new Error('rejected before it queued'));

  const lockIsFree = async () => {
    const [row] = await client<{ taken: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(${LOCK_KEY}) AS taken`;
    return row?.taken;
  };

  beforeEach(() => {
    stage = new LockStage(DATABASE_URL);
  });

  afterEach(async () => {
    await stage.close();
  });

  afterAll(async () => {
    await client.end();
  });

  it('answers with both requests, in the order they were given', async () => {
    expect(
      await stage.overlap(
        takeLock,
        () => queueFor('first'),
        () => queueFor('second')
      )
    ).toEqual(['first', 'second']);
  });

  it('surfaces the error of a first request that never queued, without starting the second', async () => {
    const second = vi.fn(() => queueFor('second'));

    await expect(
      stage.overlap(takeLock, failBeforeQueueing, second)
    ).rejects.toThrow('rejected before it queued');

    expect(second).not.toHaveBeenCalled();
    expect(await lockIsFree()).toBe(true);
  });

  it('surfaces the error of a second request that never queued, once the first has settled', async () => {
    const settled = vi.fn();

    await expect(
      stage.overlap(
        takeLock,
        () => queueFor('first').finally(settled),
        failBeforeQueueing
      )
    ).rejects.toThrow('rejected before it queued');

    expect(settled).toHaveBeenCalledOnce();
    expect(await lockIsFree()).toBe(true);
  });

  it('waits for the second request when the first fails after the lock is released', async () => {
    const settled = vi.fn();

    await expect(
      stage.overlap(
        takeLock,
        async () => {
          await queueFor('first');
          throw new Error('rejected after it queued');
        },
        () => queueFor('second').finally(settled)
      )
    ).rejects.toThrow('rejected after it queued');

    expect(settled).toHaveBeenCalledOnce();
  });
});

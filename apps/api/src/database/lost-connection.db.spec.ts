import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

import { DB_AVAILABLE } from '../test-support/database';

const LOSE_CONNECTION_MID_TRANSACTION = `
  import postgres from 'postgres';

  const sql = postgres(process.env.DATABASE_URL, { max: 1 });
  const transaction = await sql
    .begin((tx) => tx\`select pg_terminate_backend(pg_backend_pid())\`)
    .then(() => 'committed', (error) => error.code);
  const [{ pool }] = await sql\`select 'usable' as pool\`;
  await sql.end();
  console.log(JSON.stringify({ transaction, pool }));
`;

describe.runIf(DB_AVAILABLE)('a connection lost inside a transaction', () => {
  // In a child process because postgres.js 3 threw from a timer callback: no promise rejects, the process just dies.
  it('rejects the transaction and leaves the process and its pool running', async () => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '--eval', LOSE_CONNECTION_MID_TRANSACTION],
      { timeout: 4000 }
    );

    expect(JSON.parse(stdout)).toEqual({
      transaction: '57P01',
      pool: 'usable',
    });
  });
});

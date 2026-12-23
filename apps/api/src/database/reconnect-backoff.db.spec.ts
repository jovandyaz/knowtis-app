import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { Sql } from 'postgres';
import { describe, expect, it } from 'vitest';

import { AccessDatabase } from '../modules/notes/infrastructure/persistence/access-database';
import { DATABASE_CLIENT, DatabaseModule } from './database.module';

const env = { DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/unused_test' };

async function mainPool(): Promise<Sql> {
  const moduleRef = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        ignoreEnvFile: true,
        load: [() => env],
      }),
      DatabaseModule,
    ],
  }).compile();
  return moduleRef.get<Sql>(DATABASE_CLIENT);
}

describe('reconnecting after an outage', () => {
  it.each([
    ['main', mainPool],
    ['access', async () => new AccessDatabase(new ConfigService(env)).client],
  ])(
    'lets the %s pool try again within a second of a failed attempt',
    async (_name, openPool) => {
      const { options } = await openPool();

      expect(options.backoff).toBeGreaterThan(0);
      expect(options.backoff).toBeLessThanOrEqual(1);
    }
  );
});

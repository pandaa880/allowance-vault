// Each test file gets a database of its own on the test Postgres, and drops it.
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { z } from 'zod';
import { migrateChain } from '../../src/infrastructure/pg/migrate.js';
import { testQueries } from './sql.js';

const databaseUrl =
  process.env['DATABASE_URL'] ?? 'postgres://vault:vault@127.0.0.1:54329/vault_test';

export interface TestDatabase {
  readonly pool: Pool;
  drop(): Promise<void>;
}

export async function createTestDatabase({ migrated = true } = {}): Promise<TestDatabase> {
  const name = `chain_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: databaseUrl, max: 1 });
  await admin.query(testQueries.createDatabase(name));
  const url = new URL(databaseUrl);
  url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: url.toString(), max: 8 });
  // A connection the server drops must fail its query, not the test process.
  pool.on('error', () => undefined);
  if (migrated) await migrateChain(pool);
  return {
    pool,
    async drop() {
      await pool.end();
      await admin.query(testQueries.dropDatabase(name));
      await admin.end();
    },
  };
}

const rows = z.array(z.object({ signature: z.string() }));

export async function makeOlder(pool: Pool, allowance: string, seconds: number): Promise<void> {
  await pool.query(testQueries.makeOlder, [allowance, seconds]);
}

/** An attack: history removed behind the trigger's back. Returns the signatures it was in. */
export async function deleteEvents(pool: Pool, allowance: string, name: string): Promise<string[]> {
  const found = rows.parse(
    (await pool.query(testQueries.signaturesByName, [allowance, name])).rows,
  );
  const client = await pool.connect();
  try {
    await client.query(testQueries.disableAppendOnly);
    await client.query(testQueries.deleteByName, [allowance, name]);
    await client.query(testQueries.enableAppendOnly);
  } finally {
    client.release();
  }
  return found.map((row) => row.signature);
}

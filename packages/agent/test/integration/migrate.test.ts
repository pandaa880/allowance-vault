import { randomUUID } from 'node:crypto';
import { createPgPool, migrate } from '@allowance-vault/ledger';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrateAgent } from '../../src/infrastructure/pg/migrate.js';
import { databaseUrl, databaseUrlFor } from '../support/db.js';
import { runCli } from '../support/processes.js';
import { admin, inspect } from '../support/sql.js';

const dbName = `agent_migrate_test_${randomUUID().replaceAll('-', '')}`;
let adminPool: Pool;
let fresh: Pool;

beforeAll(async () => {
  adminPool = createPgPool(databaseUrl);
  await adminPool.query(admin.createDatabase(dbName));
  fresh = createPgPool(databaseUrlFor(dbName));
});
afterAll(async () => {
  await fresh.end();
  await adminPool.query(admin.dropDatabase(dbName));
  await adminPool.end();
});

describe('G3 migrating an empty database', () => {
  it('applies the agent files once, beside the ledger’s', async () => {
    // No trailing slash: the runner must still look inside the directory, not beside it.
    const directory = new URL('../../src/infrastructure/migrations', import.meta.url);
    expect(await migrate(fresh, { directory })).toEqual(['agent_0001_init.sql']);
    expect(await migrateAgent(fresh)).toEqual([]);
    expect(await migrate(fresh)).toContain('0001_init.sql');
    expect(await migrate(fresh)).toEqual([]);
    expect(await migrateAgent(fresh)).toEqual([]);
  });

  it('pins the search_path of every trigger function', async () => {
    const { rows } = await fresh.query<{ proconfig: string[] | null }>(inspect.agentFunctions);
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row.proconfig).toContain('search_path=pg_catalog, pg_temp');
  });
});

/** An empty database, and `migrate` run on it with no other setting. */
async function emptyDatabase(work: (migrateCli: () => Promise<number>) => Promise<void>) {
  const name = `agent_migrate_cli_${randomUUID().replaceAll('-', '')}`;
  await adminPool.query(admin.createDatabase(name));
  try {
    await work(async () => {
      const env = { DATABASE_URL: databaseUrlFor(name), TEMPORAL_ADDRESS: '' };
      const { code, stdout, stderr } = await runCli(['migrate'], env);
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
      const [, count] = /^migrations run: (\d+)\n$/.exec(stdout) ?? [];
      return Number(count);
    });
  } finally {
    await adminPool.query(admin.dropDatabase(name));
  }
}

describe('the migrate command', { timeout: 60_000 }, () => {
  it('runs everything once, and nothing the second time', async () => {
    await emptyDatabase(async (migrateCli) => {
      expect(await migrateCli()).toBeGreaterThan(1);
      expect(await migrateCli()).toBe(0);
    });
  });

  it('runs each file once when two start together', async () => {
    let alone = 0;
    await emptyDatabase(async (migrateCli) => void (alone = await migrateCli()));
    await emptyDatabase(async (migrateCli) => {
      const [first, second] = await Promise.all([migrateCli(), migrateCli()]);
      expect(first + second).toBe(alone);
    });
  });
});

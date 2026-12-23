import { randomUUID } from 'node:crypto';
import { createPgPool, migrate } from '@allowance-vault/ledger';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrateAgent } from '../../src/infrastructure/pg/migrate.js';
import { databaseUrl, databaseUrlFor } from '../support/db.js';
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
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.proconfig).toContain('search_path=pg_catalog, pg_temp');
  });
});

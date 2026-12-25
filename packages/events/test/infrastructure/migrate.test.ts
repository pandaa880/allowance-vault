import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { migrate } from '@allowance-vault/ledger';
import { describe, expect, it } from 'vitest';
import { migrateChain } from '../../src/infrastructure/pg/migrate.js';
import { PgEventStore } from '../../src/infrastructure/pg/pg-event-store.js';
import { chainQueries } from '../../src/infrastructure/pg/queries.js';
import { createTestDatabase } from '../support/database.js';
import { newAddress } from '../support/ids.js';

const FIRST = 'chain_0001_init.sql';

describe('the migrations of the chain schema', () => {
  it('runs on a database that already tracks allowances, and twice', async () => {
    const db = await createTestDatabase({ migrated: false });
    const directory = await mkdtemp(join(tmpdir(), 'chain-migrations-'));
    try {
      const first = new URL(`../../src/infrastructure/migrations/${FIRST}`, import.meta.url);
      await copyFile(first, join(directory, FIRST));
      await migrate(db.pool, { directory: pathToFileURL(directory) });
      const allowance = newAddress();
      await db.pool.query(chainQueries.insertAllowance, [allowance]);

      expect(await migrateChain(db.pool)).toContain('chain_0002_matched_at.sql');
      expect(await migrateChain(db.pool)).toEqual([]);

      const [found] = await new PgEventStore(db.pool).allowances();
      expect(found).toMatchObject({ address: allowance, matchedAt: null, ageMs: null });
      expect(found?.trackedAgeMs).toBeLessThan(60_000);
    } finally {
      await rm(directory, { recursive: true, force: true });
      await db.drop();
    }
  });
});

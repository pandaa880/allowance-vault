import { migrate } from '@allowance-vault/ledger';
import { migrateChain } from '@allowance-vault/events/chain';
import { describe, expect, it } from 'vitest';
import { createTestDatabase } from '../../../events/test/support/database.js';
import { migrateVault } from '../../src/infrastructure/pg/migrate.js';

describe('the migrations of the vault schema', () => {
  it('run beside those of the ledger and the chain, and twice', async () => {
    const db = await createTestDatabase({ migrated: false });
    try {
      await migrate(db.pool);
      await migrateChain(db.pool);

      expect(await migrateVault(db.pool)).toContain('vault_0001_init.sql');
      expect(await migrateVault(db.pool)).toEqual([]);
      // The database user is called `vault` too: the runner must still find its own table.
      expect(await migrate(db.pool)).toEqual([]);
      expect(await migrateChain(db.pool)).toEqual([]);
    } finally {
      await db.drop();
    }
  });
});

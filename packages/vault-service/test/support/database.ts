// A database of its own per test file, with all three schemas.
import { createTestDatabase as createChainDatabase } from '../../../events/test/support/database.js';
import { migrate } from '@allowance-vault/ledger';
import { migrateVault } from '../../src/infrastructure/pg/migrate.js';

export async function createTestDatabase() {
  const database = await createChainDatabase();
  await migrate(database.pool);
  await migrateVault(database.pool);
  return database;
}

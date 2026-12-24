/** What the drive and the recorded run share: a throwaway database and a Temporal dev server. */
import { randomUUID } from 'node:crypto';
import { createPgPool, migrate } from '@allowance-vault/ledger';
import { startTemporal } from '../../../payout-workflow/test/support/harness.js';
import { migrateAgent } from '../../src/infrastructure/pg/migrate.js';
import { assertLocalDatabase, databaseUrl, databaseUrlFor } from '../support/db.js';
import { admin } from '../support/sql.js';

export type Cleanup = (work: () => Promise<unknown>) => void;

/** Everything the worker and the CLI need, on this machine only. */
export async function startStack(onExit: Cleanup) {
  assertLocalDatabase(databaseUrl);
  const name = `agent_drive_${randomUUID().replaceAll('-', '')}`;
  const url = databaseUrlFor(name);
  const server = createPgPool(databaseUrl);
  onExit(() => server.end());
  await server.query(admin.createDatabase(name));
  onExit(() => server.query(admin.dropDatabase(name)));
  const storePool = createPgPool(url);
  onExit(() => storePool.end());
  const ledgerPool = createPgPool(url);
  onExit(() => ledgerPool.end());
  await migrate(ledgerPool);
  await migrateAgent(storePool);
  const temporal = await startTemporal();
  onExit(() => temporal.teardown());
  return { url, storePool, ledgerPool, temporal };
}

export type Stack = Awaited<ReturnType<typeof startStack>>;

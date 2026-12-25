import { migrate } from '@allowance-vault/ledger';
import type { Pool } from 'pg';

/** The shared runner, on this package's own files. */
export const migrateVault = (pool: Pick<Pool, 'connect'>): Promise<string[]> =>
  migrate(pool, { directory: new URL('../migrations/', import.meta.url) });

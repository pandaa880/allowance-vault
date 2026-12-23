import { migrate, type MigrateOptions } from '@allowance-vault/ledger';
import type { Pool } from 'pg';

const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);

/** The agent's own files, run by the ledger's migration runner. */
export const migrateAgent = (
  pool: Pick<Pool, 'connect'>,
  options: Omit<MigrateOptions, 'directory'> = {},
): Promise<string[]> => migrate(pool, { ...options, directory: MIGRATIONS_DIR });

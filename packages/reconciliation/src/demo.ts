// `pnpm demo`: needs only Postgres. It works in a database of its own and drops it afterwards.
import { createPgPool, migrate } from '@allowance-vault/ledger';
import { withThrowawayDatabase } from './demo-database.js';
import { runDemo } from './demo-scenario.js';
import { toMarkdown } from './domain/render.js';

const serverUrl =
  process.env['DATABASE_URL'] ?? 'postgres://vault:vault@localhost:54329/vault_test';

const { matching, mismatched, before, applied } = await withThrowawayDatabase(
  serverUrl,
  async (pool: ReturnType<typeof createPgPool>) => {
    await migrate(pool);
    return runDemo(pool);
  },
  createPgPool,
);
process.stdout.write(
  [
    `matching claim ${matching}; injected amount mismatch on claim ${mismatched}`,
    '',
    toMarkdown(before.report, before.actions),
    'After --apply:',
    '',
    toMarkdown(applied.report, applied.actions),
  ].join('\n'),
);

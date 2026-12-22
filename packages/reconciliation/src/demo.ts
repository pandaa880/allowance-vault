// `pnpm demo`: needs only Postgres. It works in a database of its own and drops it afterwards.
import { randomUUID } from 'node:crypto';
import { createPgPool, migrate } from '@allowance-vault/ledger';
import { createDemoDatabase, dropDemoDatabase } from './demo-queries.js';
import { runDemo } from './demo-scenario.js';
import { toMarkdown } from './domain/render.js';

const serverUrl =
  process.env['DATABASE_URL'] ?? 'postgres://vault:vault@localhost:54329/vault_test';
const name = `reconcile_demo_${randomUUID().replaceAll('-', '')}`;
const url = new URL(serverUrl);
url.pathname = `/${name}`;

const admin = createPgPool(serverUrl);
try {
  await admin.query(createDemoDatabase(name));
  const pool = createPgPool(url.href);
  try {
    await migrate(pool);
    const { matching, mismatched, before, applied } = await runDemo(pool);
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
  } finally {
    await pool.end();
    await admin.query(dropDemoDatabase(name));
  }
} finally {
  await admin.end();
}

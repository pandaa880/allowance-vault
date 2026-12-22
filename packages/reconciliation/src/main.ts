// The runnable entry: `pnpm reconcile --from <time> --to <time> [--apply] [--format json]`.
import { parseArgs } from 'node:util';
import { createPgLedger, createPgLedgerReader, createPgPool } from '@allowance-vault/ledger';
import { startReversalWorkflow } from '@allowance-vault/payout-workflow';
import { Client, Connection } from '@temporalio/client';
import { reconcileAndAct, type ReversalStarter } from './application/apply-actions.js';
import { exitCodeFor } from './domain/plan-actions.js';
import { toJson, toMarkdown } from './domain/render.js';
import { createHttpStatementSource } from './infrastructure/http-statement-source.js';

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** Unix ms, or anything `Date.parse` reads. An unreadable time is refused by the run. */
const time = (text: string | undefined): number => {
  if (text === undefined) throw new Error('--from and --to are required');
  return /^\d+$/.test(text) ? Number(text) : Date.parse(text);
};

const { values } = parseArgs({
  options: {
    apply: { type: 'boolean', default: false },
    from: { type: 'string' },
    to: { type: 'string' },
    format: { type: 'string', default: 'md' },
  },
});

let connection: Connection | undefined;

/** Connects on the first reversal only, so a dry run needs no Temporal. */
const startReversal: ReversalStarter = async (input) => {
  connection ??= await Connection.connect({
    address: process.env['TEMPORAL_ADDRESS'] ?? 'localhost:7233',
  });
  const namespace = process.env['TEMPORAL_NAMESPACE'] ?? 'default';
  return startReversalWorkflow(new Client({ connection, namespace }).workflow, input);
};

const pool = createPgPool(setting('DATABASE_URL'));
try {
  const { report, actions } = await reconcileAndAct(
    {
      source: createHttpStatementSource({ baseUrl: setting('PARTNER_URL'), fetch }),
      reader: createPgLedgerReader(pool),
      now: Date.now,
      ledgerWriter: createPgLedger(pool),
      startReversal,
    },
    { from: time(values.from), to: time(values.to) },
    { apply: values.apply },
  );
  const render = values.format === 'json' ? toJson : toMarkdown;
  process.stdout.write(`${render(report, actions)}\n`);
  process.exitCode = exitCodeFor(actions);
} finally {
  await connection?.close();
  await pool.end();
}

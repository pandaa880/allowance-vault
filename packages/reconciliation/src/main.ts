// The runnable entry: `pnpm reconcile --from <time> --to <time> [--apply] [--format json]`.
import { createPgLedger, createPgLedgerReader, createPgPool } from '@allowance-vault/ledger';
import { Client, Connection } from '@temporalio/client';
import { reconcileAndAct, type ReversalStarter } from './application/apply-actions.js';
import { parseCliArgs } from './cli-args.js';
import { exitCodeFor } from './domain/plan-actions.js';
import { toJson, toMarkdown } from './domain/render.js';
import { createHttpStatementSource } from './infrastructure/http-statement-source.js';
import { createTemporalReversalStarter } from './infrastructure/temporal-reversal-starter.js';

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

// First, so a bad command line fails before anything connects.
const { from, to, apply, format } = parseCliArgs(process.argv.slice(2));

let connection: Connection | undefined;

/** Connects on the first reversal only, so a dry run needs no Temporal. */
const startReversal: ReversalStarter = async (input) => {
  connection ??= await Connection.connect({
    address: process.env['TEMPORAL_ADDRESS'] ?? 'localhost:7233',
  });
  const namespace = process.env['TEMPORAL_NAMESPACE'] ?? 'default';
  const { workflow } = new Client({ connection, namespace });
  return createTemporalReversalStarter(workflow)(input);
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
    { from, to },
    { apply },
  );
  const render = format === 'json' ? toJson : toMarkdown;
  process.stdout.write(`${render(report, actions)}\n`);
  process.exitCode = exitCodeFor(actions);
} finally {
  await connection?.close();
  await pool.end();
}

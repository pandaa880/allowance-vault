// The runnable entry: `pnpm reconcile --from <time> --to <time> [--chain] [--apply]
// [--format json]`.
import { PgEventStore } from '@allowance-vault/events/chain';
import { createPgLedger, createPgLedgerReader, createPgPool } from '@allowance-vault/ledger';
import { isAddress } from '@solana/kit';
import { Client, Connection } from '@temporalio/client';
import { reconcileAndAct, type ReversalStarter } from './application/apply-actions.js';
import { parseCliArgs } from './cli-args.js';
import { exitCodeFor } from './domain/plan-actions.js';
import { toJson, toMarkdown } from './domain/render.js';
import { createChainFacts } from './infrastructure/event-chain-facts.js';
import { createHttpStatementSource } from './infrastructure/http-statement-source.js';
import { createTemporalReversalStarter } from './infrastructure/temporal-reversal-starter.js';

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

// First, so a bad command line or setting fails before anything connects.
const { from, to, apply, format, chain } = parseCliArgs(process.argv.slice(2));

/** The key that makes a route ours. */
function partnerAttester() {
  const value = setting('PARTNER_ATTESTER');
  if (!isAddress(value)) throw new Error('PARTNER_ATTESTER is not an address');
  return value;
}
const attester = chain ? partnerAttester() : undefined;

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
  const reader = createPgLedgerReader(pool);
  const { report, actions } = await reconcileAndAct(
    {
      source: createHttpStatementSource({ baseUrl: setting('PARTNER_URL'), fetch }),
      reader,
      now: Date.now,
      chain: attester && {
        source: createChainFacts(new PgEventStore(pool), { attester, now: Date.now }),
        ledger: reader,
      },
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

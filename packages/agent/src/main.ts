// The operator CLI: `pnpm cli <command>`. See `cli-args.ts` for the commands.
import { createPgLedgerReader, createPgPool } from '@allowance-vault/ledger';
import { Client, Connection } from '@temporalio/client';
import { describeFailure } from './application/failures.js';
import type { PayoutStarter } from './application/ports.js';
import { createAgentService } from './application/service.js';
import { parseCliArgs, USAGE, UsageError, type CliArgs } from './cli-args.js';
import { runCommand, type Outcome } from './cli-commands.js';
import { InvalidSettings, readSettings } from './env.js';
import { PgAgentStore } from './infrastructure/pg/pg-agent-store.js';
import { createTemporalPayoutStarter } from './infrastructure/temporal-starter.js';
import { noModel } from './no-model.js';

async function run(args: CliArgs): Promise<Outcome> {
  const settings = readSettings(process.env);
  let connection: Connection | undefined;
  /** Connects on the first start only, so reading and rejecting need no Temporal. */
  const starter: PayoutStarter = {
    async start(payout) {
      connection ??= await Connection.connect({ address: settings.TEMPORAL_ADDRESS });
      const client = new Client({ connection, namespace: settings.TEMPORAL_NAMESPACE });
      return createTemporalPayoutStarter({ client: client.workflow }).start(payout);
    },
  };
  // A pool each: see `AgentServiceDeps.ledger`.
  const storePool = createPgPool(settings.DATABASE_URL);
  const ledgerPool = createPgPool(settings.DATABASE_URL);
  try {
    const service = createAgentService({
      store: new PgAgentStore(storePool),
      ledger: createPgLedgerReader(ledgerPool),
      model: noModel,
      starter,
    });
    return await runCommand(service, args);
  } finally {
    // A close that fails must not replace the answer of a command that has already run.
    await Promise.allSettled([connection?.close(), storePool.end(), ledgerPool.end()]);
  }
}

/** Only our own two errors have messages that are safe to print. */
function failure(error: unknown): Outcome {
  if (error instanceof UsageError) return { exitCode: 1, error: `${error.message}\n${USAGE}` };
  if (error instanceof InvalidSettings) return { exitCode: 1, error: error.message };
  return { exitCode: 1, error: `failed: ${describeFailure(error)}` };
}

let outcome: Outcome;
try {
  outcome = await run(parseCliArgs(process.argv.slice(2)));
} catch (error) {
  outcome = failure(error);
}
if (outcome.out !== undefined) process.stdout.write(`${outcome.out}\n`);
if (outcome.error !== undefined) process.stderr.write(`${outcome.error}\n`);
process.exitCode = outcome.exitCode;

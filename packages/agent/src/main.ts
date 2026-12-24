// The operator CLI: `pnpm cli <command>`. See `cli-args.ts` for the commands.
import { createPgLedgerReader, createPgPool, migrate } from '@allowance-vault/ledger';
import { Client, Connection } from '@temporalio/client';
import { describeFailure } from './application/failures.js';
import type { ModelPort, PayoutStarter } from './application/ports.js';
import { createAgentService } from './application/service.js';
import { parseCliArgs, USAGE, UsageError, type CliArgs } from './cli-args.js';
import { runCommand, type Outcome, type ServiceArgs } from './cli-commands.js';
import { InvalidSettings, readDatabaseSettings, readModelSettings, readSettings } from './env.js';
import { createDeepSeekModel } from './infrastructure/model/deepseek-model.js';
import { migrateAgent } from './infrastructure/pg/migrate.js';
import { PgAgentStore } from './infrastructure/pg/pg-agent-store.js';
import { createTemporalPayoutStarter } from './infrastructure/temporal-starter.js';
import { noModel } from './no-model.js';

async function runMigrations(): Promise<Outcome> {
  const pool = createPgPool(readDatabaseSettings(process.env).DATABASE_URL);
  try {
    // The ledger's first: the agent's files are recorded in the table it creates.
    const ran = [...(await migrate(pool)), ...(await migrateAgent(pool))];
    return { exitCode: 0, out: `migrations run: ${ran.length}` };
  } finally {
    await pool.end();
  }
}

/** Only `propose` calls a model, so only it reads the key. */
function modelFor({ command }: ServiceArgs): ModelPort {
  if (command !== 'propose') return noModel;
  const { DEEPSEEK_API_KEY, DEEPSEEK_MODEL } = readModelSettings(process.env);
  return createDeepSeekModel({ apiKey: DEEPSEEK_API_KEY, model: DEEPSEEK_MODEL });
}

const note = (line: string): void => void process.stderr.write(`${line}\n`);

async function run(args: CliArgs): Promise<Outcome> {
  if (args.command === 'migrate') return runMigrations();
  const settings = readSettings(process.env);
  const model = modelFor(args);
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
      model,
      starter,
    });
    return await runCommand(service, args, note);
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

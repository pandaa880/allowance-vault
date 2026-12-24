// The worker process: `pnpm worker`. Pays claims and does the timed upkeep until SIGTERM.
import { createPgLedger, createPgLedgerReader, createPgPool } from '@allowance-vault/ledger';
import { MockPartnerClient } from '@allowance-vault/mock-partner';
import { createPayoutWorker, DEFAULT_TIMING } from '@allowance-vault/payout-workflow';
import { Client, Connection } from '@temporalio/client';
import { DefaultLogger, NativeConnection, Runtime } from '@temporalio/worker';
import { currentScopeFor } from './application/current-scope.js';
import { describeFailure } from './application/failures.js';
import { MAINTENANCE_INTERVAL_MS, runEvery, runMaintenance } from './application/maintenance.js';
import { InvalidSettings, readWorkerSettings } from './env.js';
import { PgAgentStore } from './infrastructure/pg/pg-agent-store.js';
import { createTemporalPayoutStarter } from './infrastructure/temporal-starter.js';
import { noModel } from './no-model.js';

const log = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

async function main(): Promise<void> {
  const settings = readWorkerSettings(process.env);
  const namespace = settings.TEMPORAL_NAMESPACE;
  const address = settings.TEMPORAL_ADDRESS;
  // Signals are handled here, so the worker is asked to stop exactly once.
  Runtime.install({ logger: new DefaultLogger('ERROR'), shutdownSignals: [] });
  const storePool = createPgPool(settings.DATABASE_URL);
  const ledgerPool = createPgPool(settings.DATABASE_URL);
  const native = await NativeConnection.connect({ address });
  const connection = await Connection.connect({ address });
  try {
    const store = new PgAgentStore(storePool);
    const worker = await createPayoutWorker({
      connection: native,
      namespace,
      ledger: createPgLedger(ledgerPool),
      partner: new MockPartnerClient({
        baseUrl: settings.PARTNER_URL,
        timeoutMs: DEFAULT_TIMING.submitTimeoutMs,
      }),
      currentScopeFor: currentScopeFor(store),
    });
    const client = new Client({ connection, namespace });
    const deps = {
      store,
      ledger: createPgLedgerReader(ledgerPool),
      model: noModel,
      starter: createTemporalPayoutStarter({ client: client.workflow }),
    };

    const stop = new AbortController();
    const running = worker.run();
    stop.signal.addEventListener('abort', () => {
      if (worker.getState() === 'RUNNING') worker.shutdown();
    });
    for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => stop.abort());
    process.stdout.write('ready\n');
    const tick = () => runMaintenance(deps, log, stop.signal);
    const maintaining = runEvery(tick, MAINTENANCE_INTERVAL_MS, stop.signal);
    try {
      await running;
    } finally {
      // A worker that died takes the upkeep down with it, so the process does not live on idle.
      stop.abort();
      await maintaining;
    }
  } finally {
    await Promise.allSettled([connection.close(), native.close()]);
    await Promise.allSettled([storePool.end(), ledgerPool.end()]);
  }
}

try {
  await main();
} catch (error) {
  log(error instanceof InvalidSettings ? error.message : `failed: ${describeFailure(error)}`);
  process.exit(1);
}

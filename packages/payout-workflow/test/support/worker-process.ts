// A payout worker in its own process, so the kill-worker test can SIGKILL it mid pay call.
// Started by `startWorkerProcess` (harness.ts); prints "ready" once it polls the task queue.
import { createPgLedger, createPgPool } from '@allowance-vault/ledger';
import { MockPartnerClient } from '@allowance-vault/mock-partner';
import { DefaultLogger, NativeConnection, Runtime } from '@temporalio/worker';
import { createPayoutWorker } from '../../src/infrastructure/temporal.js';

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`worker process: ${name} is not set`);
  return value;
}

Runtime.install({ logger: new DefaultLogger('ERROR') });
const connection = await NativeConnection.connect({ address: setting('TEMPORAL_ADDRESS') });
const worker = await createPayoutWorker({
  connection,
  namespace: setting('TEMPORAL_NAMESPACE'),
  taskQueue: setting('TASK_QUEUE'),
  workflowBundle: { codePath: setting('WORKFLOW_BUNDLE_PATH') },
  ledger: createPgLedger(createPgPool(setting('DATABASE_URL'))),
  // Longer than the test waits: the process is killed while this pay call is still open.
  partner: new MockPartnerClient({ baseUrl: setting('PARTNER_URL'), timeoutMs: 60_000 }),
  // The child process always restores against the claim's own period.
  currentScopeFor: (claim) => claim.scope,
});
process.stdout.write('ready\n');
await worker.run();

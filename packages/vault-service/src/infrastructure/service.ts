// The service: the chain reader, the consumer, the expirer, the payout worker and the webhook
// receiver in one process. Nothing here is remembered across a restart that is not in Postgres or
// Temporal.
import { createClusterRpc } from '@allowance-vault/client';
import {
  createChainRpc,
  DEFAULT_SETTINGS,
  PgEventStore,
  readChain,
  readerClock,
  type Report as ReaderReport,
} from '@allowance-vault/events/chain';
import { createPgLedger, createPgLedgerReader, createPgPool } from '@allowance-vault/ledger';
import { MockPartnerClient } from '@allowance-vault/mock-partner';
import {
  createPayoutWorker,
  createWebhookReceiver,
  type PayoutTiming,
} from '@allowance-vault/payout-workflow';
import { serve, type ServerType } from '@hono/node-server';
import { createSolanaRpc } from '@solana/kit';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection } from '@temporalio/worker';
import { once } from 'node:events';
import {
  createChainClaims,
  createClaimDetails,
  createCurrentScope,
} from '../application/chain-ports.js';
import { createConsumer } from '../application/consumer.js';
import { createExpirer } from '../application/expirer.js';
import { createPassLoop } from '../application/pass-loop.js';
import { closeAll, runWorker, together, type Part } from '../application/supervise.js';
import type { Report, ServiceReport } from '../application/ports.js';
import { createExpireSender } from './expire-sender.js';
import { PgDetailsStore } from './pg/pg-details-store.js';
import type { ServiceSettings } from './settings.js';
import { CHAIN_TASK_QUEUE, createPayoutWorkflows } from './temporal-workflows.js';

const PARTNER_TIMEOUT_MS = 10_000;
const PASS_EVERY_MS = 10_000;

export interface VaultServiceConfig extends ServiceSettings {
  readonly report: (report: ServiceReport | ReaderReport) => void;
  readonly taskQueue?: string;
  /** Shorter waits, for a local run. */
  readonly timing?: Partial<PayoutTiming>;
}

export interface VaultService {
  /** Until `signal` aborts; then waits for the work under way. Rejects if a part failed. */
  run(signal: AbortSignal): Promise<void>;
}

type Resources = Array<() => Promise<unknown>>;

async function listen(
  fetch: Parameters<typeof serve>[0]['fetch'],
  port: number,
): Promise<ServerType> {
  const server = serve({ fetch, port, hostname: '127.0.0.1' });
  await once(server, 'listening');
  return server;
}

const closeServer = (server: ServerType): Promise<void> =>
  new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    // A kept-alive connection with nothing on it would hold the close back.
    if ('closeIdleConnections' in server) server.closeIdleConnections();
  });

async function start(
  config: VaultServiceConfig,
  resources: Resources,
): Promise<ReadonlyArray<Part>> {
  const { report, taskQueue = CHAIN_TASK_QUEUE, timing } = config;
  const reportService: Report = report;
  const now = Date.now;

  const pool = createPgPool(config.databaseUrl);
  resources.push(() => pool.end());
  const store = new PgEventStore(pool);
  const details = new PgDetailsStore(pool);
  const ledger = createPgLedger(pool);

  const address = config.temporalAddress;
  const connection = await Connection.connect({ address });
  resources.push(() => connection.close());
  const native = await NativeConnection.connect({ address });
  resources.push(() => native.close());
  const { workflow } = new Client({ connection, namespace: config.temporalNamespace });

  const consumer = createConsumer({
    store,
    rpc: createChainRpc(createSolanaRpc(config.rpcUrl)),
    details,
    ledger,
    reserves: createPgLedgerReader(pool),
    workflows: createPayoutWorkflows({ client: workflow, taskQueue, timing }),
    terms: { attester: config.partnerAttester, settlement: config.partnerSettlement },
    now,
    report: reportService,
  });
  const expirer = createExpirer({
    store,
    expire: createExpireSender({
      rpc: createClusterRpc(createSolanaRpc(config.rpcUrl)),
      feePayer: config.feePayer,
    }),
    now,
    report: reportService,
  });
  const loop = createPassLoop({ consumer, expirer, everyMs: PASS_EVERY_MS, report: reportService });

  const receiver = createWebhookReceiver({
    secret: config.webhookSecret,
    ledger,
    workflows: workflow,
    taskQueue,
    ...(timing ? { timing } : {}),
  });

  const reader = {
    rpc: createChainRpc(createSolanaRpc(config.rpcUrl)),
    store,
    config: {
      genesisHash: config.genesisHash,
      mints: new Set([config.usdcMint]),
      oldTransaction: config.oldTransaction,
    },
    settings: DEFAULT_SETTINGS,
    clock: readerClock,
    report,
    onRound: () => loop.wake(),
  };

  const server = await listen(receiver.fetch, config.webhookPort);
  resources.push(() => closeServer(server));

  // Last: a worker holds its connection until it has run, so nothing may fail after this.
  const worker = await createPayoutWorker({
    connection: native,
    namespace: config.temporalNamespace,
    taskQueue,
    ledger,
    partner: new MockPartnerClient({ baseUrl: config.partnerUrl, timeoutMs: PARTNER_TIMEOUT_MS }),
    chainClaims: createChainClaims(store),
    claimDetails: createClaimDetails(store, details),
    currentScopeFor: createCurrentScope(store),
  });

  return [
    (signal) => readChain(reader, signal),
    (signal) => loop.run(signal),
    (signal) => runWorker(worker, signal),
  ];
}

export function createVaultService(config: VaultServiceConfig): VaultService {
  return {
    async run(signal) {
      const resources: Resources = [];
      try {
        await together(signal, await start(config, resources));
      } finally {
        await closeAll(resources, (error) =>
          config.report({ kind: 'failed', part: 'shutdown', allowance: null, claim: null, error }),
        );
      }
    },
  };
}

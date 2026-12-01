import { randomUUID } from 'node:crypto';
import {
  createFakeClaimSource,
  type ClaimReleased,
  type FakeSourceKnobs,
} from '@allowance-vault/events';
import type { Ledger } from '@allowance-vault/ledger';
import {
  createMockPartner,
  MockPartnerClient,
  type FetchLike,
  type MockPartnerConfig,
} from '@allowance-vault/mock-partner';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import type { Worker, WorkflowBundle } from '@temporalio/worker';
import type { PayoutClaim, PayoutTiming } from '../../src/domain/payout.js';
import { createPayoutActivities } from '../../src/application/activities.js';
import {
  createPayoutWorker,
  createTemporalClaimStarter,
} from '../../src/infrastructure/temporal.js';

/** The throwaway test Postgres from docker compose (same default as the ledger's tests). */
export const databaseUrl: string =
  process.env['DATABASE_URL'] ?? 'postgres://vault:vault@localhost:54329/vault_test';

/**
 * A local Temporal dev server. Uses `TEMPORAL_CLI_PATH` when set (a local install), otherwise the
 * SDK downloads the CLI once and caches it (CI).
 */
export function startTemporal(): Promise<TestWorkflowEnvironment> {
  const path = process.env['TEMPORAL_CLI_PATH'];
  return TestWorkflowEnvironment.createLocal(
    path ? { server: { executable: { type: 'existing-path', path } } } : {},
  );
}

/** Test timings: seconds, not minutes. The stuck limit is out of reach unless a test lowers it. */
export const FAST: PayoutTiming = {
  notFoundWindowMs: 5_000,
  pollIntervalMs: 200,
  stuckAfterMs: 60_000,
  submitTimeoutMs: 5_000,
};

/** A claim of an unequal, recognisable amount in a freshly funded period of its own. */
export async function fundedClaim(ledger: Ledger, amount = 1_234_567n): Promise<PayoutClaim> {
  const scope = `period-${randomUUID()}`;
  const funded = await ledger.fundAllowance({
    idempotencyKey: randomUUID(),
    scope,
    currency: 'USDC',
    amount: 10_000_000n,
  });
  if (!funded.ok) throw new Error(`funding failed: ${funded.error.kind}`);
  return { claimId: randomUUID(), scope, currency: 'USDC', amount: amount.toString() };
}

export const releasedEvent = (claim: PayoutClaim): ClaimReleased => ({ ...claim });

export interface ScenarioOptions {
  readonly env: TestWorkflowEnvironment;
  readonly bundle: WorkflowBundle;
  readonly ledger: Ledger;
  readonly partner: MockPartnerConfig;
  readonly timing?: Partial<PayoutTiming>;
  readonly knobs?: FakeSourceKnobs;
  /** Runs after each pay call reached the partner (and before the caller sees the reply). */
  readonly afterPayCall?: (call: number) => Promise<void>;
}

/**
 * One isolated payout setup: its own task queue, an in-process mock partner reached through an
 * injected `fetch` (no sockets: a `drop` fault surfaces as a transport error after the debit), the
 * fake source and a way to start workers.
 */
export function scenario(options: ScenarioOptions) {
  const { env, bundle, ledger, timing = FAST } = options;
  const taskQueue = `payouts-${randomUUID()}`;
  const partner = createMockPartner(options.partner);

  let payCalls = 0;
  const fetch: FetchLike = async (input, init) => {
    const request = new Request(input, init);
    const isPayCall = request.method === 'POST';
    try {
      return await partner.app.fetch(request);
    } finally {
      if (isPayCall) {
        payCalls += 1;
        await options.afterPayCall?.(payCalls);
      }
    }
  };
  const client = new MockPartnerClient({
    baseUrl: 'http://mock-partner.test',
    timeoutMs: 1_000,
    fetch,
  });
  const starter = createTemporalClaimStarter({ client: env.client.workflow, taskQueue, timing });
  const source = createFakeClaimSource({
    starter,
    ...(options.knobs ? { knobs: options.knobs } : {}),
  });

  return {
    partner,
    source,
    /** The activities as a worker runs them, for calling one directly (as reconciliation would). */
    activities: createPayoutActivities({ ledger, partner: client }),
    newWorker: (): Promise<Worker> =>
      createPayoutWorker({
        connection: env.nativeConnection,
        taskQueue,
        workflowBundle: bundle,
        ledger,
        partner: client,
      }),
  };
}

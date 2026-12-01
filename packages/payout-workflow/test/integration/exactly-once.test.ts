import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPgLedger, createPgPool, migrate, type Ledger } from '@allowance-vault/ledger';
import type { PayoutStore } from '@allowance-vault/mock-partner';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import {
  bundleWorkflowCode,
  DefaultLogger,
  Runtime,
  type WorkflowBundle,
} from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { payoutStatusQuery } from '../../src/application/workflows.js';
import type { PayoutClaim, PayoutResult } from '../../src/domain/payout.js';
import { payoutWorkflowId, workflowsPath } from '../../src/infrastructure/temporal.js';
import {
  FAST,
  databaseUrl,
  fundedClaim,
  releasedEvent,
  scenario,
  startTemporal,
  startWorkerProcess,
  type ScenarioOptions,
} from '../support/harness.js';
import { serveOverHttp } from '../support/http.js';

// FR-20 and FR-22 (slice 1, "paid exactly once"): each test ends by checking the three places a
// double payout would show: the partner's payouts for the reference, the ledger's period totals
// and the claim's status history.

let env: TestWorkflowEnvironment;
let bundle: WorkflowBundle;
let bundleDir: string | undefined;
let bundlePath: string;
let pool: ReturnType<typeof createPgPool>;
let ledger: Ledger;

beforeAll(async () => {
  Runtime.install({ logger: new DefaultLogger('ERROR') });
  env = await startTemporal();
  bundle = await bundleWorkflowCode({ workflowsPath, logger: new DefaultLogger('ERROR') });
  // The same bundle as a file, for the worker running in a child process.
  bundleDir = await mkdtemp(join(tmpdir(), 'payout-bundle-'));
  bundlePath = join(bundleDir, 'workflows.js');
  await writeFile(bundlePath, bundle.code);
  pool = createPgPool(databaseUrl);
  await migrate(pool);
  ledger = createPgLedger(pool);
}, 180_000);

afterAll(async () => {
  await env?.teardown();
  await pool?.end();
  if (bundleDir) await rm(bundleDir, { recursive: true, force: true });
});

type Setup = Omit<ScenarioOptions, 'env' | 'bundle' | 'ledger'>;
const setup = (options: Setup) => scenario({ env, bundle, ledger, ...options });

const resultOf = (claim: PayoutClaim): Promise<PayoutResult> =>
  env.client.workflow.getHandle(payoutWorkflowId(claim.claimId)).result();

/** Activity types the workflow scheduled, in order, from its event history. */
async function scheduledActivities(claim: PayoutClaim): Promise<string[]> {
  const history = await env.client.workflow
    .getHandle(payoutWorkflowId(claim.claimId))
    .fetchHistory();
  return (history.events ?? []).flatMap((event) => {
    const name = event.activityTaskScheduledEventAttributes?.activityType?.name;
    return name ? [name] : [];
  });
}

const payoutIds = async (store: PayoutStore, claim: PayoutClaim): Promise<string[]> =>
  (await store.listPayoutsByReference(claim.claimId)).map((p) => p.id);

/** Paid once: the money left the period exactly once and nothing stays reserved (L1, L2). */
async function expectPaidOnce(claim: PayoutClaim): Promise<void> {
  const summary = await ledger.periodSummary(claim.scope);
  expect(summary.released).toBe(BigInt(claim.amount));
  expect(summary.reserved).toBe(0n);
  expect(summary.unused).toBe(10_000_000n - BigInt(claim.amount));
  const status = await ledger.claimStatus(claim.claimId);
  // Slice 1 ends at an unverified `paid`: a poll answer is not a signed receipt.
  expect(status.ok && status.value.status).toEqual({ state: 'paid', receiptVerified: false });
}

describe('PayoutWorkflow: paid exactly once', { timeout: 60_000 }, () => {
  it('strong partner debits then drops the reply, events are duplicated → one payout', async () => {
    const t = setup({ partner: { mode: 'strong', timeout: 'drop' }, knobs: { duplicates: 2 } });
    const claim = await fundedClaim(ledger);
    const worker = await t.newWorker();

    const result = await worker.runUntil(async () => {
      const deliveries = await t.source.publish([releasedEvent(claim)]);
      expect(deliveries.map((d) => d.outcome)).toEqual(['started', 'duplicate', 'duplicate']);
      return resultOf(claim);
    });

    expect(result).toEqual({ outcome: 'paid', payoutId: 'po_mock_1', payCalls: 1 });
    expect(await payoutIds(t.partner.store, claim)).toEqual(['po_mock_1']);
    await expectPaidOnce(claim);
    // A late duplicate after the payout finished starts nothing either.
    expect(await t.source.redeliver(releasedEvent(claim))).toEqual({
      claimId: claim.claimId,
      outcome: 'duplicate',
    });
  });

  it('weak partner answers not_found inside the window → the workflow waits → one payout', async () => {
    const t = setup({
      partner: { mode: 'weak', timeout: 'drop', enquiryNotFoundDelayMs: 1_500 },
      timing: { ...FAST, notFoundWindowMs: 10_000 },
    });
    const claim = await fundedClaim(ledger, 2_345_678n);
    const worker = await t.newWorker();

    const result = await worker.runUntil(async () => {
      await t.source.publish([releasedEvent(claim)]);
      return resultOf(claim);
    });

    expect(result).toEqual({ outcome: 'paid', payoutId: 'po_mock_1', payCalls: 1 });
    expect(await payoutIds(t.partner.store, claim)).toEqual(['po_mock_1']);
    await expectPaidOnce(claim);
  });

  it('attack: weak partner forgets the reference and pays twice → the ledger refuses the second settle (L1)', async () => {
    // The not-found window is set shorter than the partner's real lag, and the partner loses its
    // dedupe record: the retried pay call creates a second payout. The workflow settles the one it
    // learns about; when the first one turns up (reconciliation, slice 2), its settle is refused.
    const t = setup({
      partner: { mode: 'weak', timeout: 'drop', enquiryNotFoundDelayMs: 3_000 },
      timing: { ...FAST, notFoundWindowMs: 500 },
      afterPayCall: async (call) => {
        if (call === 1) await t.partner.forgetReference(claim.claimId);
      },
    });
    const claim = await fundedClaim(ledger, 3_456_789n);
    const worker = await t.newWorker();

    const result = await worker.runUntil(async () => {
      await t.source.publish([releasedEvent(claim)]);
      return resultOf(claim);
    });

    expect(result).toMatchObject({ outcome: 'paid', payoutId: 'po_mock_2' });
    expect(await payoutIds(t.partner.store, claim)).toEqual(['po_mock_1', 'po_mock_2']);
    await expect(t.activities.settleClaim(claim, 'po_mock_1')).rejects.toThrow(/ClaimNotReserved/);
    await expectPaidOnce(claim);
  });

  it('kill-worker: SIGKILL the worker process after the debit → the next worker asks first → one payout', async () => {
    // The partner debits, then holds the reply open (`hang`) until the caller goes away.
    const t = setup({
      partner: { mode: 'strong', timeout: 'hang' },
      timing: { ...FAST, submitTimeoutMs: 2_000 },
    });
    const http = await serveOverHttp(t.partner.app);
    const claim = await fundedClaim(ledger, 4_567_890n);
    try {
      const first = await startWorkerProcess({
        env,
        taskQueue: t.taskQueue,
        bundlePath,
        partnerUrl: http.baseUrl,
      });
      await t.source.publish([releasedEvent(claim)]);
      await expect
        .poll(() => payoutIds(t.partner.store, claim), { timeout: 15_000, interval: 50 })
        .toEqual(['po_mock_1']);
      await first.kill();

      // A new worker in this process. The killed pay call times out in Temporal, counts as
      // unknown, and the workflow enquires instead of paying again.
      const second = await t.newWorker();
      const result = await second.runUntil(resultOf(claim));
      expect(result).toEqual({ outcome: 'paid', payoutId: 'po_mock_1', payCalls: 1 });
      // A strong partner would also absorb a blind retry; the history shows there was none.
      const activities = await scheduledActivities(claim);
      expect(activities.filter((name) => name === 'submitPayout')).toHaveLength(1);
      expect(activities).toContain('enquirePayout');
    } finally {
      await http.close();
    }
    expect(await payoutIds(t.partner.store, claim)).toEqual(['po_mock_1']);
    await expectPaidOnce(claim);
  });

  it('a lost ClaimReleased pays nothing; a later redelivery pays once (OQ-03)', async () => {
    const claim = await fundedClaim(ledger, 5_678_901n);
    const t = setup({ partner: { mode: 'strong' }, knobs: { drop: new Set([claim.claimId]) } });
    expect(await t.source.publish([releasedEvent(claim)])).toEqual([
      { claimId: claim.claimId, outcome: 'dropped' },
    ]);
    expect(await payoutIds(t.partner.store, claim)).toEqual([]);
    expect((await ledger.claimStatus(claim.claimId)).ok).toBe(false);

    const worker = await t.newWorker();
    const result = await worker.runUntil(async () => {
      await t.source.redeliver(releasedEvent(claim));
      return resultOf(claim);
    });
    expect(result).toEqual({ outcome: 'paid', payoutId: 'po_mock_1', payCalls: 1 });
    await expectPaidOnce(claim);
  });
});

describe('PayoutWorkflow: other endings', { timeout: 60_000 }, () => {
  it('over the period cap: the reserve is refused and the partner is never called', async () => {
    const t = setup({ partner: { mode: 'strong' } });
    const claim = await fundedClaim(ledger, 10_000_001n);
    const worker = await t.newWorker();

    const result = await worker.runUntil(async () => {
      await t.source.publish([releasedEvent(claim)]);
      return resultOf(claim);
    });

    expect(result).toEqual({ outcome: 'reserve_refused' });
    expect(await payoutIds(t.partner.store, claim)).toEqual([]);
    const status = await ledger.claimStatus(claim.claimId);
    expect(status.ok && status.value.status).toEqual({
      state: 'failed',
      reason: 'reserve_refused',
    });
  });

  it('partner fails the payout: the reserve goes back to the cap', async () => {
    const t = setup({ partner: { mode: 'strong', outcome: 'failed' } });
    const claim = await fundedClaim(ledger, 6_789_012n);
    const worker = await t.newWorker();

    const result = await worker.runUntil(async () => {
      await t.source.publish([releasedEvent(claim)]);
      return resultOf(claim);
    });

    expect(result).toEqual({ outcome: 'failed', payoutId: 'po_mock_1', payCalls: 1 });
    const summary = await ledger.periodSummary(claim.scope);
    expect(summary).toMatchObject({ reserved: 0n, released: 0n, unused: 10_000_000n });
    const status = await ledger.claimStatus(claim.claimId);
    expect(status.ok && status.value.status).toEqual({ state: 'failed', reason: 'partner_failed' });
  });

  it('status query: reports payout_unknown while the partner is silent, then stuck', async () => {
    const t = setup({
      partner: { mode: 'weak', timeout: 'drop', enquiryNotFoundDelayMs: 2_000 },
      timing: { ...FAST, notFoundWindowMs: 10_000, stuckAfterMs: 500 },
    });
    const claim = await fundedClaim(ledger, 7_890_123n);
    const worker = await t.newWorker();
    const handle = env.client.workflow.getHandle(payoutWorkflowId(claim.claimId));

    await worker.runUntil(async () => {
      await t.source.publish([releasedEvent(claim)]);
      await expect
        .poll(() => handle.query(payoutStatusQuery), { timeout: 5_000, interval: 100 })
        .toMatchObject({ phase: 'payout_unknown', stuck: true, payoutId: null });
      await handle.result();
    });
    await expectPaidOnce(claim);
  });
});

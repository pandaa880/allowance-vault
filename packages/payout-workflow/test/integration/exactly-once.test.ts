import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPgLedger, createPgPool, migrate, type Ledger } from '@allowance-vault/ledger';
import { serveMockPartner, type PayoutStore } from '@allowance-vault/mock-partner';
import { forgetfulQuoteStore } from '../support/forgetful-store.js';
import { ApplicationFailure, WorkflowFailedError } from '@temporalio/client';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import {
  bundleWorkflowCode,
  DefaultLogger,
  Runtime,
  type WorkflowBundle,
} from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { payoutStatusQuery, payoutWorkflow } from '../../src/application/workflows.js';
import { NEEDS_ATTENTION, type PayoutClaim, type PayoutResult } from '../../src/domain/payout.js';
import { payoutWorkflowId, workflowsPath } from '../../src/infrastructure/temporal.js';
import {
  CONFIRMED_RATE,
  FAST,
  databaseUrl,
  fundedClaim,
  releasedEvent,
  scenario,
  startTemporal,
  startWorkerProcess,
  type ScenarioOptions,
  type WorkerProcess,
} from '../support/harness.js';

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

/**
 * Paid once: the money left the period exactly once and nothing stays reserved (L1, L2). `path` is
 * the stored history: `direct` = reserved, paid; `via_unknown` = reserved, payout_unknown, paid.
 */
async function expectPaidOnce(claim: PayoutClaim, path: 'direct' | 'via_unknown'): Promise<void> {
  const summary = await ledger.periodSummary(claim.scope);
  expect(summary.released).toBe(BigInt(claim.amount));
  expect(summary.reserved).toBe(0n);
  expect(summary.unused).toBe(10_000_000n - BigInt(claim.amount));
  const status = await ledger.claimStatus(claim.claimId);
  // Slice 1 ends at an unverified `paid`: a poll answer is not a signed receipt.
  expect(status.ok && status.value).toEqual({
    status: { state: 'paid', receiptVerified: false },
    seq: path === 'direct' ? 2 : 3,
  });
}

/** Still reserved: the workflow stopped or waits, and no money was booked as gone. */
async function expectStillReserved(claim: PayoutClaim): Promise<void> {
  const summary = await ledger.periodSummary(claim.scope);
  expect(summary).toMatchObject({ reserved: BigInt(claim.amount), released: 0n });
}

/** The failure type of a workflow that ended with a non-retryable error. */
async function failureTypeOf(workflowId: string): Promise<string | undefined> {
  const error: unknown = await env.client.workflow
    .getHandle(workflowId)
    .result()
    .then(
      () => undefined,
      (failure: unknown) => failure,
    );
  if (!(error instanceof WorkflowFailedError)) return undefined;
  return error.cause instanceof ApplicationFailure ? (error.cause.type ?? undefined) : undefined;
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
    await expectPaidOnce(claim, 'via_unknown');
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
    await expectPaidOnce(claim, 'via_unknown');
  });

  it('attack: weak partner forgets the reference and pays twice → the ledger refuses the second settle (L1)', async () => {
    // The not-found window is set shorter than the partner's real lag, and the partner loses its
    // dedupe record: the retried pay call creates a second payout. The workflow settles the one it
    // learns about; when the first one turns up (reconciliation, slice 2), its settle is refused.
    const t = setup({
      partner: {
        mode: 'weak',
        timeout: 'drop',
        enquiryNotFoundDelayMs: 3_000,
        store: forgetfulQuoteStore(),
      },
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

    // Pay calls: 1 creates po_mock_1 (then forgotten), 2 creates po_mock_2, 3 dedupes to po_mock_2.
    expect(result).toEqual({ outcome: 'paid', payoutId: 'po_mock_2', payCalls: 3 });
    expect(await payoutIds(t.partner.store, claim)).toEqual(['po_mock_1', 'po_mock_2']);
    await expect(t.activities.settleClaim(claim, 'po_mock_1')).rejects.toThrow(/ClaimNotReserved/);
    await expectPaidOnce(claim, 'via_unknown');
  });

  it('kill-worker: SIGKILL the worker process after the debit → the next worker asks first → one payout', async () => {
    // The partner debits, then holds the reply open (`hang`) until the caller goes away.
    const t = setup({
      partner: { mode: 'strong', timeout: 'hang' },
      timing: { ...FAST, submitTimeoutMs: 2_000 },
    });
    const http = await serveMockPartner(t.partner);
    const claim = await fundedClaim(ledger, 4_567_890n);
    let first: WorkerProcess | undefined;
    try {
      first = await startWorkerProcess({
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
      await first?.kill();
      await http.close();
    }
    expect(await payoutIds(t.partner.store, claim)).toEqual(['po_mock_1']);
    await expectPaidOnce(claim, 'via_unknown');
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
    await expectPaidOnce(claim, 'direct');
  });

  it('a pay call lost before it reached the partner: not_found past the window → paid once on the second call', async () => {
    const t = setup({
      partner: { mode: 'strong' },
      timing: { ...FAST, notFoundWindowMs: 500 },
      lostPayCalls: new Set([1]),
    });
    const claim = await fundedClaim(ledger, 1_357_913n);
    const worker = await t.newWorker();

    const result = await worker.runUntil(async () => {
      await t.source.publish([releasedEvent(claim)]);
      return resultOf(claim);
    });

    expect(result).toEqual({ outcome: 'paid', payoutId: 'po_mock_1', payCalls: 2 });
    expect(await payoutIds(t.partner.store, claim)).toEqual(['po_mock_1']);
    await expectPaidOnce(claim, 'via_unknown');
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

  it.each([
    ['in the pay-call reply', 'none'],
    ['found by enquiry after the reply was dropped', 'drop'],
  ] as const)(
    'partner fails the payout (%s): the reserve goes back to the cap',
    async (_how, timeout) => {
      const t = setup({ partner: { mode: 'strong', outcome: 'failed', timeout } });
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
      expect(status.ok && status.value.status).toEqual({
        state: 'failed',
        reason: 'partner_failed',
      });
    },
  );

  it('status query: a payout that stays pending shows payout_unknown, then stuck; funds stay reserved', async () => {
    // The partner never finishes the payout, so the state the test reads cannot slip away.
    const t = setup({
      partner: { mode: 'strong', outcome: 'pending' },
      timing: { ...FAST, stuckAfterMs: 500 },
    });
    const claim = await fundedClaim(ledger, 7_890_123n);
    const worker = await t.newWorker();
    const handle = env.client.workflow.getHandle(payoutWorkflowId(claim.claimId));

    await worker.runUntil(async () => {
      await t.source.publish([releasedEvent(claim)]);
      await expect
        .poll(() => handle.query(payoutStatusQuery), { timeout: 10_000, interval: 100 })
        .toMatchObject({ phase: 'payout_unknown', stuck: true, payoutId: 'po_mock_1' });
      await expectStillReserved(claim);
      await handle.terminate('test done');
    });
    expect(await payoutIds(t.partner.store, claim)).toEqual(['po_mock_1']);
  });

  it('attack: a partner that keeps losing payouts stops at the pay-call budget, funds still reserved', async () => {
    // Every pay call is forgotten, so each retry pays again. The budget (3) bounds the damage and
    // hands the claim to a human; the ledger books nothing as paid.
    const t = setup({
      partner: {
        mode: 'weak',
        timeout: 'drop',
        enquiryNotFoundDelayMs: 3_000,
        store: forgetfulQuoteStore(),
      },
      timing: { ...FAST, notFoundWindowMs: 300 },
      afterPayCall: async () => t.partner.forgetReference(claim.claimId),
    });
    const claim = await fundedClaim(ledger, 8_901_234n);
    const worker = await t.newWorker();

    const failure = await worker.runUntil(async () => {
      await t.source.publish([releasedEvent(claim)]);
      return failureTypeOf(payoutWorkflowId(claim.claimId));
    });

    expect(failure).toBe(NEEDS_ATTENTION.partner);
    expect(await payoutIds(t.partner.store, claim)).toHaveLength(3);
    await expectStillReserved(claim);
  });

  it('a second run for a claim that was already paid (old history deleted) stops before paying', async () => {
    const t = setup({ partner: { mode: 'strong' } });
    const claim = await fundedClaim(ledger, 9_012_345n);
    const worker = await t.newWorker();

    const failure = await worker.runUntil(async () => {
      await t.source.publish([releasedEvent(claim)]);
      await resultOf(claim);
      // Another workflow id stands for "the first run's id no longer blocks a new start".
      const rerunId = `rerun-${claim.claimId}`;
      await env.client.workflow.start(payoutWorkflow, {
        workflowId: rerunId,
        taskQueue: t.taskQueue,
        args: [{ claim, confirmedRatePaisePerUsdc: CONFIRMED_RATE, timing: FAST }],
      });
      return failureTypeOf(rerunId);
    });

    expect(failure).toBe(NEEDS_ATTENTION.claim);
    expect(await payoutIds(t.partner.store, claim)).toEqual(['po_mock_1']);
    await expectPaidOnce(claim, 'direct');
  });
});

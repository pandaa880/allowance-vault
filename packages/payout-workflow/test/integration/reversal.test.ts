import { randomUUID } from 'node:crypto';
import { createPgLedger, createPgPool, migrate, type Ledger } from '@allowance-vault/ledger';
import { generateWebhookSecret, type ReversalReason } from '@allowance-vault/mock-partner';
import { ApplicationFailure, WorkflowFailedError } from '@temporalio/client';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import {
  bundleWorkflowCode,
  DefaultLogger,
  Runtime,
  type LogMetadata,
  type WorkflowBundle,
} from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createReversalActivities,
  createWebhookReceiver,
  type PayoutClaim,
  type WebhookAlertKind,
} from '../../src/index.js';
import { NEEDS_ATTENTION } from '../../src/domain/payout.js';
import {
  payoutWorkflowId,
  reversalWorkflowId,
  workflowsPath,
} from '../../src/infrastructure/temporal.js';
import {
  FAST,
  databaseUrl,
  releasedEvent,
  scenario,
  startTemporal,
  type ScenarioOptions,
} from '../support/harness.js';
import { paidPayout, reversedPayout, signedWebhook } from '../support/webhook.js';

// R1-R11 (ReversalWorkflow money tests) + E1 (payout then reversal, end to end) against a real
// Postgres ledger and a real local Temporal worker. The receiver uses the real Temporal client so
// a reversed webhook schedules the workflow; the worker books the reversal.

let env: TestWorkflowEnvironment;
let bundle: WorkflowBundle;
let pool: ReturnType<typeof createPgPool>;
let ledger: Ledger;

beforeAll(async () => {
  Runtime.install({
    logger: new DefaultLogger('WARN', ({ message, meta }) =>
      logged.push({ message, meta, atMs: Date.now() }),
    ),
  });
  env = await startTemporal();
  bundle = await bundleWorkflowCode({ workflowsPath, logger: new DefaultLogger('ERROR') });
  pool = createPgPool(databaseUrl);
  await migrate(pool);
  ledger = createPgLedger(pool);
}, 180_000);

afterAll(async () => {
  await env?.teardown();
  await pool?.end();
});

const FUNDED = 10_000_000n;
/** Every warning and error the workers logged, workflow logs included. */
const logged: { message: string; meta: LogMetadata | undefined; atMs: number }[] = [];
const WAITING = 'reversal still waiting for the payout to be booked';
const waitingAlerts = (claimId: string) =>
  logged.filter((entry) => entry.message === WAITING && entry.meta?.['claimId'] === claimId);
const secret = generateWebhookSecret();

interface Claim {
  readonly claimId: string;
  readonly scope: string;
  readonly currency: 'USDC';
  readonly amount: bigint;
}

async function opened(amount = 1_234_567n): Promise<Claim> {
  const scope = `period-${randomUUID()}`;
  const funded = await ledger.fundAllowance({
    idempotencyKey: randomUUID(),
    scope,
    currency: 'USDC',
    amount: FUNDED,
  });
  if (!funded.ok) throw new Error(`fund failed: ${funded.error.kind}`);
  const claimId = randomUUID();
  const open = await ledger.openClaim({ claimId, scope, currency: 'USDC', amount });
  if (!open.ok) throw new Error(`open failed: ${open.error.kind}`);
  return { claimId, scope, currency: 'USDC', amount };
}

async function reserve(claim: Claim): Promise<void> {
  const posted = await ledger.reserveClaim({ ...claim, idempotencyKey: randomUUID() });
  if (!posted.ok) throw new Error(`reserve failed: ${posted.error.kind}`);
  await ledger.applyClaimEvent(claim.claimId, { type: 'reserved' });
}

/** `reserved → paid`, without reserving again (the claim is already reserved). */
async function payReserved(claim: Claim): Promise<void> {
  await ledger.applyClaimEvent(claim.claimId, { type: 'partner_paid', receiptVerified: false });
  const settled = await ledger.settleClaim({ ...claim, idempotencyKey: randomUUID() });
  if (!settled.ok) throw new Error(`settle failed: ${settled.error.kind}`);
}

async function pay(claim: Claim): Promise<void> {
  await reserve(claim);
  await payReserved(claim);
}

async function fail(claim: Claim): Promise<void> {
  await reserve(claim);
  await ledger.applyClaimEvent(claim.claimId, { type: 'partner_failed' });
  const released = await ledger.releaseClaim({ ...claim, idempotencyKey: randomUUID() });
  if (!released.ok) throw new Error(`release failed: ${released.error.kind}`);
}

/** `paid → settled`: `reconciled` needs a verified receipt, so pay the verified path first. */
async function settle(claim: Claim): Promise<void> {
  await reserve(claim);
  await ledger.applyClaimEvent(claim.claimId, { type: 'partner_paid', receiptVerified: true });
  const settled = await ledger.settleClaim({ ...claim, idempotencyKey: randomUUID() });
  if (!settled.ok) throw new Error(`settle failed: ${settled.error.kind}`);
  await ledger.applyClaimEvent(claim.claimId, { type: 'reconciled' });
}

const statusOf = (claimId: string) => ledger.claimStatus(claimId);

const view = async (claimId: string) => {
  const status = await statusOf(claimId);
  if (!status.ok) throw new Error(`status failed: ${status.error.kind}`);
  return status.value.status;
};

type Setup = Omit<ScenarioOptions, 'env' | 'bundle' | 'ledger' | 'partner'> & {
  readonly partner?: ScenarioOptions['partner'];
};

function setup(options: Setup = {}) {
  const t = scenario({
    env,
    bundle,
    ledger,
    partner: options.partner ?? { mode: 'strong' },
    ...options,
  });
  const alerts: WebhookAlertKind[] = [];
  const receiver = createWebhookReceiver({
    alert: (kind) => alerts.push(kind),
    secret,
    ledger,
    workflows: env.client.workflow,
    taskQueue: t.taskQueue,
    // The reversal workflow's wait window: seconds, not the production default of minutes.
    timing: FAST,
  });
  return { ...t, receiver, alerts };
}

type Receiver = ReturnType<typeof createWebhookReceiver>;

async function postReversal(
  receiver: Receiver,
  claim: Pick<Claim, 'claimId' | 'amount'>,
  payoutId: string,
  reason: ReversalReason = 'bank_return',
): Promise<Response> {
  const signed = signedWebhook(
    secret,
    reversedPayout(claim.claimId, claim.amount.toString(), reason, payoutId),
  );
  return receiver.request('/webhooks/partner', {
    method: 'POST',
    body: signed.body,
    headers: signed.headers,
  });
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

/** How many status transitions the claim has been through. */
const seqOf = async (claimId: string) => {
  const status = await statusOf(claimId);
  if (!status.ok) throw new Error(`status failed: ${status.error.kind}`);
  return status.value.seq;
};

const wire = (claim: Claim): PayoutClaim => ({ ...claim, amount: claim.amount.toString() });

/** Activity types a workflow scheduled, in order. */
async function scheduledActivities(workflowId: string): Promise<string[]> {
  const history = await env.client.workflow.getHandle(workflowId).fetchHistory();
  return (history.events ?? []).flatMap((event) => {
    const name = event.activityTaskScheduledEventAttributes?.activityType?.name;
    return name ? [name] : [];
  });
}

const POLL = { timeout: 10_000, interval: 50 };

/** How many times the reversal workflow tried to book. */
const reversalAttempts = async (workflowId: string): Promise<number> =>
  (await scheduledActivities(workflowId)).filter((name) => name === 'reverseClaim').length;

const runIdOf = async (workflowId: string): Promise<string> =>
  (await env.client.workflow.getHandle(workflowId).describe()).runId;

async function expectReversed(claim: Claim, restored: boolean): Promise<void> {
  const summary = await ledger.periodSummary(claim.scope);
  expect(summary.reserved).toBe(0n);
  expect(summary.unused <= summary.authorized).toBe(true);
  expect(summary.released).toBe(0n);
  expect(summary.refunded).toBe(claim.amount);
  expect(summary.restored).toBe(restored ? claim.amount : 0n);
  expect(summary.unused).toBe(FUNDED - (restored ? 0n : claim.amount));
  expect(await view(claim.claimId)).toEqual({ state: 'reversed' });
}

describe('ReversalWorkflow', { timeout: 60_000 }, () => {
  it('R1 a paid claim reversed: refunds and restores the cap in the same period', async () => {
    const t = setup();
    const claim = await opened();
    await pay(claim);
    const worker = await t.newWorker();
    const payoutId = 'po_r1';

    const response = await worker.runUntil(async () => {
      const res = await postReversal(t.receiver, claim, payoutId);
      expect(res.status).toBe(200);
      await expect
        .poll(() => view(claim.claimId), { timeout: 15_000, interval: 50 })
        .toEqual({
          state: 'reversed',
        });
      return res;
    });

    expect(response.status).toBe(200);
    await expectReversed(claim, true);
  });

  it('R3 a settled claim reversed: post-settlement adjustment, cap restored', async () => {
    const t = setup();
    const claim = await opened();
    await settle(claim);
    const worker = await t.newWorker();
    const payoutId = 'po_r3';

    await worker.runUntil(async () => {
      const res = await postReversal(t.receiver, claim, payoutId);
      expect(res.status).toBe(200);
      await expect
        .poll(async () => (await ledger.periodSummary(claim.scope)).refunded, {
          timeout: 15_000,
          interval: 50,
        })
        .toBe(claim.amount);
    });

    const summary = await ledger.periodSummary(claim.scope);
    expect(summary).toMatchObject({ released: 0n, refunded: claim.amount, restored: claim.amount });
    expect(summary.unused).toBe(FUNDED);
    expect(await view(claim.claimId)).toEqual({ state: 'settled' });
    const adjustments = await ledger.claimAdjustments(claim.claimId);
    expect(adjustments.ok && adjustments.value.map((a) => a.reason)).toEqual(['bank_return']);
  });

  it('R2 a different current scope: refunds but does not restore the cap', async () => {
    const t = setup({ currentScopeFor: () => 'another-period' });
    const claim = await opened();
    await pay(claim);
    const worker = await t.newWorker();
    const payoutId = 'po_r2';

    await worker.runUntil(async () => {
      const res = await postReversal(t.receiver, claim, payoutId);
      expect(res.status).toBe(200);
      await expect
        .poll(() => view(claim.claimId), { timeout: 15_000, interval: 50 })
        .toEqual({
          state: 'reversed',
        });
    });

    await expectReversed(claim, false);
  });

  it('R2 the period closes between two attempts: refund only, no restore', async () => {
    let period: string | undefined;
    const t = setup({ currentScopeFor: (record) => period ?? record.scope });
    const claim = await opened();
    await reserve(claim);
    const worker = await t.newWorker();
    const workflowId = reversalWorkflowId('po_r2_closes');

    await worker.runUntil(async () => {
      expect((await postReversal(t.receiver, claim, 'po_r2_closes')).status).toBe(200);
      // A second attempt is scheduled only after the first was refused.
      await expect.poll(() => reversalAttempts(workflowId), POLL).toBeGreaterThanOrEqual(2);
      period = 'the-next-period';
      await payReserved(claim);
      await env.client.workflow.getHandle(workflowId).result();
    });

    await expectReversed(claim, false);
  });

  it('R7 a duplicate reversed webhook (same payout id): one refund, both acknowledged', async () => {
    const t = setup();
    const claim = await opened();
    await pay(claim);
    const worker = await t.newWorker();
    const payoutId = 'po_r7';

    await worker.runUntil(async () => {
      const first = await postReversal(t.receiver, claim, payoutId);
      expect(first.status).toBe(200);
      const workflowId = reversalWorkflowId(payoutId);
      await env.client.workflow.getHandle(workflowId).result();
      const run = await runIdOf(workflowId);
      // The first workflow finished (not failed), so the id still blocks a second start: 200.
      const second = await postReversal(t.receiver, claim, payoutId);
      expect(second.status).toBe(200);
      expect(await runIdOf(workflowId)).toBe(run);
    });

    await expectReversed(claim, true);
  });

  it('R7 a failed reversal redelivered after the claim is paid: books once', async () => {
    const t = setup();
    const claim = await opened();
    await reserve(claim);
    const worker = await t.newWorker();
    const workflowId = reversalWorkflowId('po_r7_again');

    await worker.runUntil(async () => {
      expect((await postReversal(t.receiver, claim, 'po_r7_again')).status).toBe(200);
      const failedRun = await runIdOf(workflowId);
      // Ends the run without a booking, as an operator would.
      await env.client.workflow.getHandle(workflowId).terminate();

      await payReserved(claim);
      expect((await postReversal(t.receiver, claim, 'po_r7_again')).status).toBe(200);
      await env.client.workflow.getHandle(workflowId).result();
      expect(await runIdOf(workflowId)).not.toBe(failedRun);
    });

    await expectReversed(claim, true);
    expect(await seqOf(claim.claimId)).toBe(3);
  });

  it('R4 a reversal before the payout is booked waits, then books once the payout lands', async () => {
    const t = setup();
    const claim = await opened();
    await reserve(claim);
    const worker = await t.newWorker();
    const payoutId = 'po_r4';

    await worker.runUntil(async () => {
      const res = await postReversal(t.receiver, claim, payoutId);
      expect(res.status).toBe(200);
      // The first attempt saw `reserved` and is now backing off.
      await expect
        .poll(() => reversalAttempts(reversalWorkflowId(payoutId)), POLL)
        .toBeGreaterThanOrEqual(2);
      expect(await view(claim.claimId)).toEqual({ state: 'reserved' });
      // The payout lands; the workflow retries and books.
      await payReserved(claim);
      await expect
        .poll(() => view(claim.claimId), { timeout: 20_000, interval: 50 })
        .toEqual({
          state: 'reversed',
        });
    });

    await expectReversed(claim, true);
  });

  it('R6 a reversal for a failed payout fails non-retryably and writes nothing', async () => {
    const t = setup();
    const claim = await opened();
    await fail(claim);
    const worker = await t.newWorker();
    const payoutId = 'po_r6';

    const failure = await worker.runUntil(async () => {
      const res = await postReversal(t.receiver, claim, payoutId);
      expect(res.status).toBe(200);
      return failureTypeOf(reversalWorkflowId(payoutId));
    });

    expect(failure).toBe(NEEDS_ATTENTION.reversal);
    expect(await reversalAttempts(reversalWorkflowId(payoutId))).toBe(1);
    expect(await view(claim.claimId)).toEqual({ state: 'failed', reason: 'partner_failed' });
    const summary = await ledger.periodSummary(claim.scope);
    expect(summary).toMatchObject({ released: 0n, refunded: 0n, restored: 0n });
    expect(summary.unused).toBe(FUNDED);
  });

  it('R8 a second payout id on an already reversed claim is refused: nothing more booked', async () => {
    const t = setup();
    const claim = await opened();
    await pay(claim);
    const worker = await t.newWorker();

    await worker.runUntil(async () => {
      const first = await postReversal(t.receiver, claim, 'po_r8a');
      expect(first.status).toBe(200);
      await expect
        .poll(() => view(claim.claimId), { timeout: 15_000, interval: 50 })
        .toEqual({
          state: 'reversed',
        });
      const second = await postReversal(t.receiver, claim, 'po_r8b');
      expect(second.status).toBe(200);
      await expect
        .poll(() => failureTypeOf(reversalWorkflowId('po_r8b')), { timeout: 15_000, interval: 50 })
        .toBe(NEEDS_ATTENTION.reversal);
    });

    expect(await reversalAttempts(reversalWorkflowId('po_r8b'))).toBe(1);
    await expectReversed(claim, true);
    expect(await seqOf(claim.claimId)).toBe(3);
  });

  it('R4 a reversal between the paid status and the release posting waits, then books', async () => {
    const t = setup();
    const claim = await opened();
    await reserve(claim);
    await ledger.applyClaimEvent(claim.claimId, { type: 'partner_paid', receiptVerified: false });
    const worker = await t.newWorker();

    await worker.runUntil(async () => {
      expect((await postReversal(t.receiver, claim, 'po_r4_gap')).status).toBe(200);
      await expect
        .poll(() => reversalAttempts(reversalWorkflowId('po_r4_gap')), POLL)
        .toBeGreaterThanOrEqual(2);
      const settled = await ledger.settleClaim({ ...claim, idempotencyKey: randomUUID() });
      expect(settled.ok).toBe(true);
      await env.client.workflow.getHandle(reversalWorkflowId('po_r4_gap')).result();
    });

    await expectReversed(claim, true);
    expect(await seqOf(claim.claimId)).toBe(3);
  });

  it('R5 a claim not paid past the window: keeps waiting, alerts once, then books once', async () => {
    const t = setup();
    const claim = await opened();
    await reserve(claim);
    const worker = await t.newWorker();
    const workflowId = reversalWorkflowId('po_r5');

    await worker.runUntil(async () => {
      const postedAtMs = Date.now();
      expect((await postReversal(t.receiver, claim, 'po_r5')).status).toBe(200);
      await expect
        .poll(() => waitingAlerts(claim.claimId).length, { timeout: 15_000, interval: 50 })
        .toBe(1);
      // Never before the window has passed.
      const alertedAtMs = waitingAlerts(claim.claimId)[0]?.atMs ?? 0;
      expect(alertedAtMs - postedAtMs).toBeGreaterThanOrEqual(FAST.notFoundWindowMs);
      const attempts = await reversalAttempts(workflowId);
      await expect
        .poll(() => reversalAttempts(workflowId), POLL)
        .toBeGreaterThanOrEqual(attempts + 2);

      const run = await env.client.workflow.getHandle(workflowId).describe();
      expect(run.status.name).toBe('RUNNING');
      expect(await ledger.claimStatus(claim.claimId)).toMatchObject({
        value: { status: { state: 'reserved' }, seq: 1 },
      });
      expect(await ledger.periodSummary(claim.scope)).toMatchObject({
        reserved: claim.amount,
        released: 0n,
        refunded: 0n,
        restored: 0n,
        unused: FUNDED - claim.amount,
      });

      await payReserved(claim);
      await env.client.workflow.getHandle(workflowId).result();
    });

    await expectReversed(claim, true);
    expect(await seqOf(claim.claimId)).toBe(3);
    expect(waitingAlerts(claim.claimId)).toHaveLength(1);
    // Ids only: nothing about the amount or scope.
    const meta = JSON.stringify(waitingAlerts(claim.claimId)[0]?.meta);
    expect(meta).not.toContain(claim.scope);
    expect(meta).not.toContain(claim.amount.toString());
  });

  it('R6 a claim that ends failed while the reversal waits: stops, nothing booked', async () => {
    const t = setup();
    const claim = await opened();
    await reserve(claim);
    const worker = await t.newWorker();
    const workflowId = reversalWorkflowId('po_r6_waiting');

    const failure = await worker.runUntil(async () => {
      expect((await postReversal(t.receiver, claim, 'po_r6_waiting')).status).toBe(200);
      await expect.poll(() => reversalAttempts(workflowId), POLL).toBeGreaterThanOrEqual(2);
      await ledger.applyClaimEvent(claim.claimId, { type: 'partner_failed' });
      const released = await ledger.releaseClaim({ ...claim, idempotencyKey: randomUUID() });
      expect(released.ok).toBe(true);
      return failureTypeOf(workflowId);
    });

    expect(failure).toBe(NEEDS_ATTENTION.reversal);
    expect(await view(claim.claimId)).toEqual({ state: 'failed', reason: 'partner_failed' });
    const summary = await ledger.periodSummary(claim.scope);
    expect(summary).toMatchObject({
      reserved: 0n,
      released: 0n,
      refunded: 0n,
      restored: 0n,
      unused: FUNDED,
    });
    expect(summary.unused <= summary.authorized).toBe(true);
  });

  it('R9 a poll sees `reversed`: the claim settles to paid, then the reversal books', async () => {
    // The partner debits, drops the reply, and the payout is reversed before anyone asks again.
    // Its own payout id: reversal workflow ids are per payout, and E1 uses the default one.
    const t = setup({
      partner: { mode: 'strong', timeout: 'drop', newPayoutId: () => 'po_r9' },
      afterPayCall: async () => {
        const reversed = await t.partner.reversePayout('po_r9', 'bank_return');
        expect(reversed.ok).toBe(true);
      },
    });
    const claim = await opened();
    const worker = await t.newWorker();

    await worker.runUntil(async () => {
      await t.source.publish([releasedEvent(wire(claim))]);
      const result = await env.client.workflow.getHandle(payoutWorkflowId(claim.claimId)).result();
      expect(result).toEqual({ outcome: 'paid', payoutId: 'po_r9', payCalls: 1 });
      // reserved, payout_unknown, paid
      expect(await ledger.claimStatus(claim.claimId)).toMatchObject({
        value: { status: { state: 'paid', receiptVerified: false }, seq: 3 },
      });
      expect((await ledger.periodSummary(claim.scope)).released).toBe(claim.amount);

      expect((await postReversal(t.receiver, claim, 'po_r9')).status).toBe(200);
      await env.client.workflow.getHandle(reversalWorkflowId('po_r9')).result();
    });

    await expectReversed(claim, true);
    expect(await seqOf(claim.claimId)).toBe(4);
  });

  it('R10 `reversed` overtakes the `paid` webhook: same end state as in order', async () => {
    // The long poll interval leaves the `paid` webhook as the only way to finish the payout.
    const t = setup({
      // The webhook's payout is checked by enquiry, so the partner must really have it.
      partner: { mode: 'strong', timeout: 'drop', newPayoutId: () => 'po_r10' },
      timing: { ...FAST, pollIntervalMs: 60_000, maxPollIntervalMs: 60_000 },
    });
    const claim = await opened();
    const worker = await t.newWorker();
    const paid = signedWebhook(
      secret,
      paidPayout(claim.claimId, claim.amount.toString(), 'po_r10'),
    );
    const postPaid = async () =>
      t.receiver.request('/webhooks/partner', {
        method: 'POST',
        body: paid.body,
        headers: paid.headers,
      });

    await worker.runUntil(async () => {
      await t.source.publish([releasedEvent(wire(claim))]);
      await expect
        .poll(() => view(claim.claimId), { timeout: 15_000, interval: 50 })
        .toEqual({ state: 'payout_unknown' });
      expect((await postReversal(t.receiver, claim, 'po_r10')).status).toBe(200);
      expect((await postPaid()).status).toBe(503);
      await env.client.workflow.getHandle(payoutWorkflowId(claim.claimId)).result();
      await env.client.workflow.getHandle(reversalWorkflowId('po_r10')).result();
      // The partner's retry of the overtaken delivery is acknowledged.
      expect((await postPaid()).status).toBe(200);
    });

    await expectReversed(claim, true);
    // reserved, payout_unknown, paid, reversed
    expect(await seqOf(claim.claimId)).toBe(4);
    expect(t.alerts).toEqual([]);
  });

  it('R11 `ClaimReleased` redelivered for a reversed claim: stops before reserving or paying', async () => {
    const t = setup();
    const claim = await opened();
    await pay(claim);
    const booked = await ledger.reverseClaim({
      claimId: claim.claimId,
      partnerPayoutId: 'po_r11',
      currentScope: claim.scope,
      adjustmentReason: 'bank_return',
    });
    expect(booked.ok).toBe(true);
    const worker = await t.newWorker();

    const failure = await worker.runUntil(async () => {
      await t.source.publish([releasedEvent(wire(claim))]);
      return failureTypeOf(payoutWorkflowId(claim.claimId));
    });

    expect(failure).toBe(NEEDS_ATTENTION.claim);
    expect(await scheduledActivities(payoutWorkflowId(claim.claimId))).toEqual([
      'openClaim',
      'claimStatus',
    ]);
    expect(await t.partner.store.listPayoutsByReference(claim.claimId)).toEqual([]);
    await expectReversed(claim, true);
    expect(await seqOf(claim.claimId)).toBe(3);
  });
});

describe('reversal racing the settlement', { timeout: 60_000 }, () => {
  it('settle and reconcile commit between the refusal and the status read: books once', async () => {
    const claim = await opened();
    await reserve(claim);
    await ledger.applyClaimEvent(claim.claimId, { type: 'partner_paid', receiptVerified: true });
    let raced = false;
    const racing: Ledger = {
      ...ledger,
      reverseClaim: async (cmd) => {
        const outcome = await ledger.reverseClaim(cmd);
        if (!raced) {
          raced = true;
          await ledger.settleClaim({ ...claim, idempotencyKey: randomUUID() });
          await ledger.applyClaimEvent(claim.claimId, { type: 'reconciled' });
        }
        return outcome;
      },
    };
    const activities = createReversalActivities({
      ledger: racing,
      currentScopeFor: (record) => record.scope,
    });

    const outcome = await activities.reverseClaim({
      claimId: claim.claimId,
      partnerPayoutId: 'po_race',
      adjustmentReason: 'bank_return',
    });

    expect(outcome).toMatchObject({
      ok: true,
      value: { recordedAs: 'post_settlement_adjustment' },
    });
    expect(await view(claim.claimId)).toEqual({ state: 'settled' });
    expect(await ledger.periodSummary(claim.scope)).toMatchObject({
      reserved: 0n,
      released: 0n,
      refunded: claim.amount,
      restored: claim.amount,
      unused: FUNDED,
    });
  });

  it('a second payout id on a settled, already reversed claim still stops at once', async () => {
    const t = setup();
    const claim = await opened();
    await settle(claim);
    const worker = await t.newWorker();

    const failure = await worker.runUntil(async () => {
      expect((await postReversal(t.receiver, claim, 'po_settled_a')).status).toBe(200);
      await env.client.workflow.getHandle(reversalWorkflowId('po_settled_a')).result();
      expect((await postReversal(t.receiver, claim, 'po_settled_b')).status).toBe(200);
      return failureTypeOf(reversalWorkflowId('po_settled_b'));
    });

    expect(failure).toBe(NEEDS_ATTENTION.reversal);
    expect(await reversalAttempts(reversalWorkflowId('po_settled_b'))).toBe(1);
    const summary = await ledger.periodSummary(claim.scope);
    expect(summary).toMatchObject({ refunded: claim.amount, restored: claim.amount });
    expect(summary.unused).toBe(FUNDED);
  });
});

describe('payout then reversal, end to end', { timeout: 60_000 }, () => {
  it('E1 the partner pays, then reverses: its own webhooks book the reversal', async () => {
    const delivered: number[] = [];
    const t = setup({
      partner: {
        mode: 'strong',
        newPayoutId: () => 'po_e1',
        webhook: {
          url: 'http://receiver.test/webhooks/partner',
          secret,
          retryDelaysMs: [100],
          fetch: async (input, init) => {
            const response = await t.receiver.request(input, init);
            delivered.push(response.status);
            return response;
          },
        },
      },
    });
    const claim = await opened();
    const worker = await t.newWorker();

    await worker.runUntil(async () => {
      await t.source.publish([releasedEvent(wire(claim))]);
      const result = await env.client.workflow.getHandle(payoutWorkflowId(claim.claimId)).result();
      expect(result).toEqual({ outcome: 'paid', payoutId: 'po_e1', payCalls: 1 });
      // The `paid` webhook (retried if it beat the workflow) verifies the receipt.
      await expect
        .poll(() => view(claim.claimId), { timeout: 15_000, interval: 50 })
        .toEqual({ state: 'paid', receiptVerified: true });
      expect((await ledger.periodSummary(claim.scope)).released).toBe(claim.amount);

      expect((await t.partner.reversePayout('po_e1', 'bank_return')).ok).toBe(true);
      await expect
        .poll(() => view(claim.claimId), { timeout: 15_000, interval: 50 })
        .toEqual({ state: 'reversed' });
      await expect.poll(() => delivered.at(-1), { timeout: 5_000 }).toBe(200);
    });

    await expectReversed(claim, true);
    // reserved, paid, paid (verified), reversed
    expect(await seqOf(claim.claimId)).toBe(4);
    expect(t.alerts).toEqual([]);
  });
});

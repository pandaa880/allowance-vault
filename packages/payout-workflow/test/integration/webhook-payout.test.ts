import { createPgLedger, createPgPool, migrate, type Ledger } from '@allowance-vault/ledger';
import { generateWebhookSecret, type Payout } from '@allowance-vault/mock-partner';
import { ApplicationFailure, WorkflowFailedError } from '@temporalio/client';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import {
  bundleWorkflowCode,
  DefaultLogger,
  Runtime,
  type WorkflowBundle,
} from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWebhookReceiver, type PayoutClaim, type WebhookAlertKind } from '../../src/index.js';
import { NEEDS_ATTENTION } from '../../src/domain/payout.js';
import { payoutWorkflowId, workflowsPath } from '../../src/infrastructure/temporal.js';
import {
  FAST,
  databaseUrl,
  fundedClaim,
  releasedEvent,
  scenario,
  startTemporal,
  type ScenarioOptions,
} from '../support/harness.js';
import { failedPayout, paidPayout, signedWebhook } from '../support/webhook.js';

// S1-S3, S6, S7: webhooks against a real running (or stopped) payout workflow, a real Postgres
// ledger and a real local Temporal server.

let env: TestWorkflowEnvironment;
let bundle: WorkflowBundle;
let pool: ReturnType<typeof createPgPool>;
let ledger: Ledger;

beforeAll(async () => {
  Runtime.install({ logger: new DefaultLogger('ERROR') });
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
const secret = generateWebhookSecret();

/** Polls so far apart that only a webhook can finish the payout within the test. */
const SLOW_POLL = { ...FAST, pollIntervalMs: 60_000, maxPollIntervalMs: 60_000 };

type Setup = Pick<
  ScenarioOptions,
  'partner' | 'timing' | 'lostPayCalls' | 'afterPayCall' | 'refusePayCalls'
>;

function setup(options: Setup) {
  const t = scenario({ env, bundle, ledger, ...options });
  const alerts: WebhookAlertKind[] = [];
  const receiver = createWebhookReceiver({
    secret,
    ledger,
    workflows: env.client.workflow,
    taskQueue: t.taskQueue,
    alert: (kind) => alerts.push(kind),
  });
  const deliver = async (payout: Payout): Promise<number> => {
    const signed = signedWebhook(secret, payout);
    const response = await receiver.request('/webhooks/partner', {
      method: 'POST',
      body: signed.body,
      headers: signed.headers,
    });
    return response.status;
  };
  return { ...t, alerts, deliver };
}

/** Names the partner's real payout: the workflow checks it by enquiry before settling. */
const paidFor = (claim: PayoutClaim): Payout =>
  paidPayout(claim.claimId, claim.amount, 'po_mock_1');

const resultOf = (claim: PayoutClaim) =>
  env.client.workflow.getHandle(payoutWorkflowId(claim.claimId)).result();

const claimView = async (claim: PayoutClaim) => {
  const status = await ledger.claimStatus(claim.claimId);
  if (!status.ok) throw new Error(`status failed: ${status.error.kind}`);
  return status.value;
};

/** Waits for the workflow to record that the pay call's outcome is unknown. */
async function untilUnknown(claim: PayoutClaim): Promise<void> {
  await expect
    .poll(
      async () => {
        const status = await ledger.claimStatus(claim.claimId);
        return status.ok ? status.value.status.state : status.error.kind;
      },
      { timeout: 15_000, interval: 50 },
    )
    .toBe('payout_unknown');
}

async function expectTotals(
  claim: PayoutClaim,
  moved: { readonly reserved?: bigint; readonly released?: bigint },
): Promise<void> {
  const reserved = moved.reserved ?? 0n;
  const released = moved.released ?? 0n;
  const summary = await ledger.periodSummary(claim.scope);
  expect(summary).toMatchObject({
    reserved,
    released,
    refunded: 0n,
    restored: 0n,
    unused: FUNDED - reserved - released,
  });
  expect(summary.unused <= summary.authorized).toBe(true);
}

describe('payout workflow with webhooks', { timeout: 60_000 }, () => {
  it('S1 a paid webhook wakes the polling workflow: settles once, receipt verified', async () => {
    const t = setup({ partner: { mode: 'strong', timeout: 'drop' }, timing: SLOW_POLL });
    const claim = await fundedClaim(ledger);
    const worker = await t.newWorker();

    await worker.runUntil(async () => {
      await t.source.publish([releasedEvent(claim)]);
      await untilUnknown(claim);
      expect(await t.deliver(paidFor(claim))).toBe(503);
      expect(await resultOf(claim)).toEqual({
        outcome: 'paid',
        payoutId: 'po_mock_1',
        payCalls: 1,
      });
      expect(await t.deliver(paidFor(claim))).toBe(200);
    });

    // reserved, payout_unknown, paid
    expect(await claimView(claim)).toEqual({
      status: { state: 'paid', receiptVerified: true },
      seq: 3,
    });
    await expectTotals(claim, { released: BigInt(claim.amount) });
  });

  it('S2 a failed webhook while polling releases the reserve once', async () => {
    const t = setup({
      partner: { mode: 'strong', timeout: 'drop', outcome: 'failed' },
      timing: SLOW_POLL,
    });
    const claim = await fundedClaim(ledger);
    const failed = failedPayout(claim.claimId, claim.amount, 'po_hook');
    const worker = await t.newWorker();

    await worker.runUntil(async () => {
      await t.source.publish([releasedEvent(claim)]);
      await untilUnknown(claim);
      expect(await t.deliver(failed)).toBe(503);
      expect(await resultOf(claim)).toEqual({
        outcome: 'failed',
        payoutId: 'po_hook',
        payCalls: 1,
      });
      expect(await t.deliver(failed)).toBe(200);
    });

    expect(await claimView(claim)).toEqual({
      status: { state: 'failed', reason: 'partner_failed' },
      seq: 3,
    });
    await expectTotals(claim, {});
    expect(t.alerts).toEqual([]);
  });

  it('S3 the same event three times: one posting, one transition', async () => {
    const t = setup({ partner: { mode: 'strong', timeout: 'drop' }, timing: SLOW_POLL });
    const claim = await fundedClaim(ledger);
    const first = await t.newWorker();
    await first.runUntil(async () => {
      await t.source.publish([releasedEvent(claim)]);
      await untilUnknown(claim);
    });

    // No worker is running, so all three arrive before the workflow can act on any of them.
    for (let delivery = 0; delivery < 3; delivery += 1) {
      expect(await t.deliver(paidFor(claim))).toBe(503);
    }
    const second = await t.newWorker();
    await second.runUntil(() => resultOf(claim));

    expect(await claimView(claim)).toEqual({
      status: { state: 'paid', receiptVerified: true },
      seq: 3,
    });
    await expectTotals(claim, { released: BigInt(claim.amount) });
  });

  it('S6 no webhook at all: polling finishes the payout', async () => {
    const t = setup({ partner: { mode: 'strong', timeout: 'drop' } });
    const claim = await fundedClaim(ledger);
    const worker = await t.newWorker();

    await worker.runUntil(async () => {
      await t.source.publish([releasedEvent(claim)]);
      await resultOf(claim);
    });

    expect(await claimView(claim)).toEqual({
      status: { state: 'paid', receiptVerified: false },
      seq: 3,
    });
    await expectTotals(claim, { released: BigInt(claim.amount) });
  });

  it('S7 a paid webhook after the workflow stopped for attention: 503, alert, nothing booked', async () => {
    // Every pay call is lost, so the pay-call budget runs out and the workflow stops.
    const t = setup({
      partner: { mode: 'strong' },
      timing: { ...FAST, notFoundWindowMs: 300 },
      lostPayCalls: new Set([1, 2, 3]),
    });
    const claim = await fundedClaim(ledger);
    const worker = await t.newWorker();

    const failure: unknown = await worker.runUntil(async () => {
      await t.source.publish([releasedEvent(claim)]);
      return resultOf(claim).then(
        () => undefined,
        (error: unknown) => error,
      );
    });
    expect(failure).toBeInstanceOf(WorkflowFailedError);
    const cause = failure instanceof WorkflowFailedError ? failure.cause : undefined;
    expect(cause instanceof ApplicationFailure && cause.type).toBe(NEEDS_ATTENTION.partner);

    expect(await t.deliver(paidFor(claim))).toBe(503);
    expect(t.alerts).toEqual(['workflow_not_running']);
    expect(await claimView(claim)).toEqual({ status: { state: 'payout_unknown' }, seq: 2 });
    await expectTotals(claim, { reserved: BigInt(claim.amount) });
  });

  it('a signal that arrives during a pay call is used before the outcome is marked unknown', async () => {
    // The webhook lands while the pay call is in flight; the reply is then dropped.
    const t = setup({
      partner: { mode: 'strong', timeout: 'drop' },
      timing: SLOW_POLL,
      afterPayCall: async () => {
        expect(await t.deliver(paidFor(claim))).toBe(503);
      },
    });
    const claim = await fundedClaim(ledger);
    const worker = await t.newWorker();

    await worker.runUntil(async () => {
      await t.source.publish([releasedEvent(claim)]);
      await resultOf(claim);
    });

    // reserved, paid: never payout_unknown
    expect(await claimView(claim)).toEqual({
      status: { state: 'paid', receiptVerified: true },
      seq: 2,
    });
    await expectTotals(claim, { released: BigInt(claim.amount) });
  });

  it('a signal never replaces a `needs_attention` answer: the workflow stops', async () => {
    const t = setup({
      partner: { mode: 'strong' },
      refusePayCalls: true,
      afterPayCall: async () => {
        expect(await t.deliver(paidFor(claim))).toBe(503);
      },
    });
    const claim = await fundedClaim(ledger);
    const worker = await t.newWorker();

    const failure: unknown = await worker.runUntil(async () => {
      await t.source.publish([releasedEvent(claim)]);
      return resultOf(claim).then(
        () => undefined,
        (error: unknown) => error,
      );
    });

    const cause = failure instanceof WorkflowFailedError ? failure.cause : undefined;
    expect(cause instanceof ApplicationFailure && cause.type).toBe(NEEDS_ATTENTION.partner);
    expect(await claimView(claim)).toEqual({ status: { state: 'reserved' }, seq: 1 });
    await expectTotals(claim, { reserved: BigInt(claim.amount) });
  });
});

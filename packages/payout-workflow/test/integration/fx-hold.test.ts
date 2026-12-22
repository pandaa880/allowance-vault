import { createPgLedger, createPgPool, migrate, type Ledger } from '@allowance-vault/ledger';
import { ActivityFailure, ApplicationFailure, WorkflowFailedError } from '@temporalio/client';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import {
  bundleWorkflowCode,
  DefaultLogger,
  Runtime,
  type WorkflowBundle,
} from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { declineSignal, reconfirmUpdate } from '../../src/application/fx-consent.js';
import { partnerEventSignal, payoutStatusQuery } from '../../src/application/workflows.js';
import { DEFAULT_QUOTE_POLICY } from '../../src/domain/fx.js';
import { NEEDS_ATTENTION, type PayoutClaim, type PayoutResult } from '../../src/domain/payout.js';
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

// ADR 0014, invariant L5, FR-24: cases Q1-Q6, H1-H8, P1, P2 (plan 05e).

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

/** No spread, so the partner quotes exactly the base rate the test sets. */
const FX = { baseRatePaisePerUsdc: 8_500n, spreadBps: 0 };
const CONFIRMED = '8500';
/** One paise beyond the 1 % band under the confirmed rate. */
const OUTSIDE = 8_414n;

type Setup = Partial<Omit<ScenarioOptions, 'env' | 'bundle' | 'ledger'>>;
const setup = (options: Setup = {}) =>
  scenario({
    env,
    bundle,
    ledger,
    confirmedRate: CONFIRMED,
    partner: { mode: 'strong', fx: FX },
    ...options,
  });

const handleOf = (claim: PayoutClaim) =>
  env.client.workflow.getHandle(payoutWorkflowId(claim.claimId));
const resultOf = (claim: PayoutClaim): Promise<PayoutResult> => handleOf(claim).result();

const untilHeld = (claim: PayoutClaim, rate = String(OUTSIDE)) =>
  expect
    .poll(() => handleOf(claim).query(payoutStatusQuery), { timeout: 15_000, interval: 50 })
    .toMatchObject({ phase: 'fx_hold', shownRatePaisePerUsdc: rate });

const reconfirm = (claim: PayoutClaim, ratePaisePerUsdc: string) =>
  handleOf(claim).executeUpdate(reconfirmUpdate, { args: [{ ratePaisePerUsdc }] });

const statusOf = async (claim: PayoutClaim) => {
  const status = await ledger.claimStatus(claim.claimId);
  return status.ok ? status.value.status : status.error.kind;
};

const fxOf = async (claim: PayoutClaim) => {
  const fx = await ledger.claimFx(claim.claimId);
  if (!fx.ok) throw new Error(`claim fx failed: ${fx.error.kind}`);
  return fx.value;
};

const totals = (claim: PayoutClaim) => ledger.periodSummary(claim.scope);

async function failureOf(claim: PayoutClaim): Promise<ApplicationFailure | undefined> {
  const error: unknown = await resultOf(claim).then(
    () => undefined,
    (failure: unknown) => failure,
  );
  if (!(error instanceof WorkflowFailedError)) return undefined;
  // An activity's refusal arrives wrapped in the activity failure.
  const cause = error.cause instanceof ActivityFailure ? error.cause.cause : error.cause;
  return cause instanceof ApplicationFailure ? cause : undefined;
}

/** Publishes the claim and runs a worker until `during` returns. */
async function run<T>(
  t: ReturnType<typeof setup>,
  claim: PayoutClaim,
  during: () => Promise<T>,
): Promise<T> {
  const worker = await t.newWorker();
  return worker.runUntil(async () => {
    await t.source.publish([releasedEvent(claim)]);
    return during();
  });
}

const paid = (payCalls = 1) => ({ outcome: 'paid', payoutId: 'po_mock_1', payCalls });

async function expectReleasedUnpaid(claim: PayoutClaim, reason: string): Promise<void> {
  expect(await statusOf(claim)).toEqual({ state: 'failed', reason });
  expect(await totals(claim)).toMatchObject({ reserved: 0n, released: 0n, unused: 10_000_000n });
}

describe('PayoutWorkflow: quotes', { timeout: 60_000 }, () => {
  it('Q1 a quote inside the band is bound, stored and paid once with its id', async () => {
    const t = setup();
    const claim = await fundedClaim(ledger);

    expect(await run(t, claim, () => resultOf(claim))).toEqual(paid());

    const fx = await fxOf(claim);
    expect(fx.terms).toEqual(DEFAULT_QUOTE_POLICY);
    expect(fx.confirmedRates).toEqual([{ seq: 1, ratePaisePerUsdc: 8_500n }]);
    expect(fx.quotes).toMatchObject([
      { quoteId: t.quoteId(1), ratePaisePerUsdc: 8_500n, targetPaise: 10_493n },
    ]);
    expect(t.payBodies).toEqual([
      { quoteId: t.quoteId(1), idempotencyKey: `payout:${claim.claimId}` },
    ]);
  });

  it.each([
    ['Q2 exactly 1 % worse', 8_415n],
    ['Q3 5 % better', 8_925n],
  ] as const)('%s than confirmed proceeds', async (_name, rate) => {
    const t = setup();
    t.partner.setBaseRate(rate);
    const claim = await fundedClaim(ledger);

    expect(await run(t, claim, () => resultOf(claim))).toEqual(paid());
    expect((await fxOf(claim)).quotes).toMatchObject([{ ratePaisePerUsdc: rate }]);
  });

  it('Q2 one paise beyond the band is held and nothing is sent', async () => {
    const t = setup();
    t.partner.setBaseRate(OUTSIDE);
    const claim = await fundedClaim(ledger);

    await run(t, claim, async () => {
      await untilHeld(claim);
      const view = await handleOf(claim).query(payoutStatusQuery);
      expect(view.holdEndsAtMs).toBeGreaterThan(Date.now() + 23 * 3_600_000);
      expect(await statusOf(claim)).toEqual({ state: 'fx_hold' });
      expect(t.payBodies).toEqual([]);
      expect((await fxOf(claim)).quotes).toEqual([]);
      await handleOf(claim).terminate('test done');
    });
  });

  it('Q4 a quote that expired before the pay call is replaced, and the claim is paid once', async () => {
    let offsetMs = -120_000;
    const t = setup({
      partner: { mode: 'strong', fx: FX, now: () => Date.now() + offsetMs },
      afterQuote: () => {
        offsetMs = 0;
      },
    });
    const claim = await fundedClaim(ledger);

    expect(await run(t, claim, () => resultOf(claim))).toEqual(paid());
    expect((await fxOf(claim)).quotes.map((q) => q.quoteId)).toEqual([t.quoteId(1), t.quoteId(2)]);
    expect(t.payBodies.map((b) => b.quoteId)).toEqual([t.quoteId(2)]);
  });

  it('Q5 the partner answers quote_expired on the pay call → re-quote, same key, paid once', async () => {
    let offsetMs = 0;
    const t = setup({
      partner: { mode: 'strong', fx: FX, now: () => Date.now() + offsetMs },
      beforePayCall: (call) => {
        if (call === 1) offsetMs = 120_000;
      },
    });
    const claim = await fundedClaim(ledger);

    expect(await run(t, claim, () => resultOf(claim))).toEqual(paid(2));
    const key = `payout:${claim.claimId}`;
    expect(t.payBodies).toEqual([
      { quoteId: t.quoteId(1), idempotencyKey: key },
      { quoteId: t.quoteId(2), idempotencyKey: key },
    ]);
    const status = await ledger.claimStatus(claim.claimId);
    // Two transitions, reserved and paid: `quote_expired` never made it `payout_unknown`.
    expect(status.ok && status.value).toEqual({
      status: { state: 'paid', receiptVerified: false },
      seq: 2,
    });
  });

  it('Q5 quote_expired on pay, then a rate outside the band → held, not unknown', async () => {
    let offsetMs = 0;
    const t = setup({
      partner: { mode: 'strong', fx: FX, now: () => Date.now() + offsetMs },
      beforePayCall: () => {
        offsetMs = 120_000;
        t.partner.setBaseRate(OUTSIDE);
      },
    });
    const claim = await fundedClaim(ledger);

    await run(t, claim, async () => {
      await untilHeld(claim);
      const status = await ledger.claimStatus(claim.claimId);
      expect(status.ok && status.value).toEqual({ status: { state: 'fx_hold' }, seq: 2 });
      expect(t.payBodies).toHaveLength(1);
      await handleOf(claim).terminate('test done');
    });
  });

  it('P2 attack: a malformed quote needs a human, it is not asked for again', async () => {
    const t = setup({
      rewrite: (kind, body) => (kind === 'quote' ? { ...body, ratePaisePerUsdc: '08500' } : body),
    });
    const claim = await fundedClaim(ledger);

    const failure = await run(t, claim, () => failureOf(claim));

    expect(failure?.type).toBe(NEEDS_ATTENTION.partner);
    expect(t.quoteCalls()).toBe(1);
    expect(t.payBodies).toEqual([]);
  });

  it('P1 attack: a paid payout when no quote was ever bound stops for a human', async () => {
    const t = setup({ timing: { ...FAST, notFoundWindowMs: 500 } });
    const claim = await fundedClaim(ledger);
    // An earlier run reserved and paid without a quote.
    const record = { ...claim, amount: BigInt(claim.amount) };
    await ledger.openClaim(record);
    await ledger.reserveClaim({ ...record, idempotencyKey: `reserve:${claim.claimId}` });
    await ledger.applyClaimEvent(claim.claimId, { type: 'reserved' });
    await t.partner.app.request('/payouts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': claim.claimId },
      body: JSON.stringify({
        amount: claim.amount,
        currency: claim.currency,
        reference: claim.claimId,
        metadata: { claimId: claim.claimId },
      }),
    });

    const failure = await run(t, claim, () => failureOf(claim));

    expect(failure?.type).toBe(NEEDS_ATTENTION.partner);
    expect(await totals(claim)).toMatchObject({ reserved: 1_234_567n, released: 0n });
  });

  it('a claim that is not USDC is refused before anything is reserved', async () => {
    const t = setup();
    const funded = await fundedClaim(ledger);
    const claim: PayoutClaim = { ...funded, scope: `inr-${funded.claimId}`, currency: 'INR' };
    await ledger.fundAllowance({
      idempotencyKey: `fund-${claim.claimId}`,
      scope: claim.scope,
      currency: 'INR',
      amount: 10_000_000n,
    });

    const failure = await run(t, claim, () => failureOf(claim));

    expect(failure?.type).toBe(NEEDS_ATTENTION.input);
    expect(await statusOf(claim)).toBe('UnknownClaim');
    expect(await totals(claim)).toMatchObject({ reserved: 0n });
  });

  it('a new run counts the rates already confirmed', async () => {
    const t = setup();
    const claim = await fundedClaim(ledger);
    const record = { ...claim, amount: BigInt(claim.amount) };
    await ledger.openClaim(record);
    await ledger.reserveClaim({ ...record, idempotencyKey: `reserve:${claim.claimId}` });
    await ledger.applyClaimEvent(claim.claimId, { type: 'reserved' });
    expect(await t.activities.openFx(claim.claimId, CONFIRMED)).toMatchObject({
      confirmations: 0,
    });
    await ledger.applyClaimEvent(claim.claimId, { type: 'fx_hold' });
    await ledger.recordConfirmedRate({
      claimId: claim.claimId,
      idempotencyKey: `reconfirm:${claim.claimId}:1`,
      ratePaisePerUsdc: OUTSIDE,
    });

    expect(await t.activities.openFx(claim.claimId, CONFIRMED)).toMatchObject({
      confirmations: 1,
      anchorRatePaisePerUsdc: String(OUTSIDE),
    });
  });

  it('a payout_unknown claim with no bound quote is never quoted again', async () => {
    const t = setup({ timing: { ...FAST, notFoundWindowMs: 300 } });
    const claim = await fundedClaim(ledger);
    const record = { ...claim, amount: BigInt(claim.amount) };
    await ledger.openClaim(record);
    await ledger.reserveClaim({ ...record, idempotencyKey: `reserve:${claim.claimId}` });
    await ledger.applyClaimEvent(claim.claimId, { type: 'reserved' });
    await ledger.applyClaimEvent(claim.claimId, { type: 'submit_unknown' });

    const failure = await run(t, claim, () => failureOf(claim));

    expect(failure?.type).toBe(NEEDS_ATTENTION.partner);
    expect(t.quoteCalls()).toBe(0);
    expect(t.payBodies).toEqual([]);
    expect(await totals(claim)).toMatchObject({ reserved: 1_234_567n });
  });

  it('a quote that never comes marks the claim stuck, reserve kept', async () => {
    const t = setup({
      timing: { ...FAST, stuckAfterMs: 500 },
      rewrite: (kind, body) => {
        if (kind === 'quote') throw new TypeError('fetch failed: the partner is down');
        return body;
      },
    });
    const claim = await fundedClaim(ledger);

    await run(t, claim, async () => {
      await expect
        .poll(() => handleOf(claim).query(payoutStatusQuery), { timeout: 10_000, interval: 50 })
        .toMatchObject({ stuck: true });
      expect(t.payBodies).toEqual([]);
      expect(await totals(claim)).toMatchObject({ reserved: 1_234_567n });
      await handleOf(claim).terminate('test done');
    });
  });
});

/** Polls so far apart that only a signal makes the workflow ask again. */
const SLOW = { ...FAST, pollIntervalMs: 60_000, maxPollIntervalMs: 60_000 };

const untilUnknown = (claim: PayoutClaim) =>
  expect
    .poll(() => statusOf(claim), { timeout: 15_000, interval: 50 })
    .toEqual({ state: 'payout_unknown' });

const signalPaid = (claim: PayoutClaim, payoutId = 'po_mock_1') =>
  handleOf(claim).signal(partnerEventSignal, { kind: 'paid', payoutId });

const signalFailed = (claim: PayoutClaim) =>
  handleOf(claim).signal(partnerEventSignal, { kind: 'failed', payoutId: 'po_mock_1' });

describe('PayoutWorkflow: a paid webhook is a wake-up, not proof', { timeout: 60_000 }, () => {
  const dropping = { mode: 'strong', fx: FX, timeout: 'drop' } as const;

  it.each([
    ['another quote', { quoteId: 'qt_other' }, 'po_mock_1'],
    ['another target', { targetAmount: '1' }, 'po_mock_1'],
    ['another payout id', {}, 'po_other'],
  ])('P1 attack: the signal names a payout with %s → human', async (_name, lie, signalled) => {
    const t = setup({
      partner: dropping,
      timing: SLOW,
      rewrite: (kind, body) => (kind === 'enquiry' ? { ...body, ...lie } : body),
    });
    const claim = await fundedClaim(ledger);

    const failure = await run(t, claim, async () => {
      await untilUnknown(claim);
      await signalPaid(claim, signalled);
      return failureOf(claim);
    });

    expect(failure?.type).toBe(NEEDS_ATTENTION.partner);
    expect(await statusOf(claim)).toEqual({ state: 'payout_unknown' });
    expect(await totals(claim)).toMatchObject({ reserved: 1_234_567n, released: 0n });
  });

  it('the signature is remembered while the enquiry has no answer', async () => {
    let failures = 2;
    const t = setup({
      partner: dropping,
      rewrite: (kind, body) => {
        if (kind !== 'enquiry' || failures === 0) return body;
        failures -= 1;
        throw new TypeError('fetch failed: the partner is down');
      },
      afterPayCall: () => signalPaid(claim),
    });
    const claim = await fundedClaim(ledger);

    expect(await run(t, claim, () => resultOf(claim))).toEqual(paid());
    expect(await statusOf(claim)).toEqual({ state: 'paid', receiptVerified: true });
  });

  it('a signed paid that the enquiry cannot find yet never leads to another pay call', async () => {
    const t = setup({
      lostPayCalls: new Set([1]),
      timing: { ...FAST, notFoundWindowMs: 300 },
      beforePayCall: () => signalPaid(claim),
    });
    const claim = await fundedClaim(ledger);

    await run(t, claim, async () => {
      await untilUnknown(claim);
      const since = Date.now();
      await expect.poll(() => Date.now() - since, { timeout: 5_000 }).toBeGreaterThan(1_000);
      expect(t.payBodies).toHaveLength(1);
      await handleOf(claim).terminate('test done');
    });
  });

  it.each([
    ['paid then failed', [signalPaid, signalFailed]],
    ['failed then paid', [signalFailed, signalPaid]],
    ['paid for two payouts', [(c: PayoutClaim) => signalPaid(c, 'po_other'), signalPaid]],
  ])('attack: %s during a pay call stops for a human', async (_name, signals) => {
    const t = setup({
      partner: dropping,
      afterPayCall: async () => {
        for (const send of signals) await send(claim);
      },
    });
    const claim = await fundedClaim(ledger);

    const failure = await run(t, claim, () => failureOf(claim));

    expect(failure?.type).toBe(NEEDS_ATTENTION.partner);
    expect(await totals(claim)).toMatchObject({ reserved: 1_234_567n, released: 0n });
  });

  it('attack: a failed signal during the enquiry after a signed paid stops for a human', async () => {
    let signalled = false;
    const t = setup({
      partner: dropping,
      timing: SLOW,
      beforeEnquiry: async () => {
        if (signalled) return;
        signalled = true;
        await signalFailed(claim);
      },
    });
    const claim = await fundedClaim(ledger);

    const failure = await run(t, claim, async () => {
      await untilUnknown(claim);
      await signalPaid(claim);
      return failureOf(claim);
    });

    expect(failure?.type).toBe(NEEDS_ATTENTION.partner);
    expect(await totals(claim)).toMatchObject({ reserved: 1_234_567n, released: 0n });
  });

  it('a signal during the re-quote stops the replacement quote from being bound', async () => {
    let offsetMs = 0;
    const t = setup({
      partner: { mode: 'strong', fx: FX, now: () => Date.now() + offsetMs },
      lostPayCalls: new Set([1]),
      timing: { ...FAST, notFoundWindowMs: 300 },
      beforePayCall: (call) => {
        if (call === 2) offsetMs = 120_000;
      },
      afterQuote: async (call) => {
        if (call === 2) await signalPaid(claim);
      },
    });
    const claim = await fundedClaim(ledger);

    await run(t, claim, async () => {
      await expect.poll(() => t.quoteCalls(), { timeout: 10_000 }).toBe(2);
      const since = Date.now();
      await expect.poll(() => Date.now() - since, { timeout: 5_000 }).toBeGreaterThan(1_000);
      expect((await fxOf(claim)).quotes).toHaveLength(1);
      expect(t.payBodies).toHaveLength(2);
      await handleOf(claim).terminate('test done');
    });
  });

  it('Q6 a timed-out pay call is enquired: no new quote while the outcome is unknown', async () => {
    let offsetMs = 0;
    const t = setup({
      partner: { mode: 'strong', fx: FX, timeout: 'drop', now: () => Date.now() + offsetMs },
      afterPayCall: async () => {
        offsetMs = 120_000;
      },
    });
    const claim = await fundedClaim(ledger);

    expect(await run(t, claim, () => resultOf(claim))).toEqual(paid());
    expect(t.quoteCalls()).toBe(1);
    expect(t.payBodies).toHaveLength(1);
  });

  it('Q6 E2 a resubmit sends the same quote first and re-quotes only on quote_expired', async () => {
    let offsetMs = 0;
    const t = setup({
      partner: { mode: 'strong', fx: FX, now: () => Date.now() + offsetMs },
      lostPayCalls: new Set([1]),
      timing: { ...FAST, notFoundWindowMs: 500 },
      beforePayCall: (call) => {
        if (call === 2) offsetMs = 120_000;
      },
    });
    const claim = await fundedClaim(ledger);

    expect(await run(t, claim, () => resultOf(claim))).toEqual(paid(3));
    expect(t.payBodies.map((b) => b.quoteId)).toEqual([t.quoteId(1), t.quoteId(1), t.quoteId(2)]);
    expect(t.quoteCalls()).toBe(2);
  });

  it('Q6 E2 quote_expired while unknown with a rate outside the band stops for a human', async () => {
    let offsetMs = 0;
    const t = setup({
      partner: { mode: 'strong', fx: FX, now: () => Date.now() + offsetMs },
      lostPayCalls: new Set([1]),
      timing: { ...FAST, notFoundWindowMs: 500 },
      beforePayCall: (call) => {
        if (call !== 2) return;
        offsetMs = 120_000;
        t.partner.setBaseRate(OUTSIDE);
      },
    });
    const claim = await fundedClaim(ledger);

    const failure = await run(t, claim, () => failureOf(claim));

    expect(failure?.type).toBe(NEEDS_ATTENTION.partner);
    expect(t.payBodies).toHaveLength(2);
    expect(await statusOf(claim)).toEqual({ state: 'payout_unknown' });
    expect(await totals(claim)).toMatchObject({ reserved: 1_234_567n, released: 0n });
  });

  it('a failed quote request keeps the reserve and is retried', async () => {
    let failures = 2;
    const t = setup({
      rewrite: (kind, body) => {
        if (kind !== 'quote' || failures === 0) return body;
        failures -= 1;
        throw new TypeError('fetch failed: the partner is down');
      },
    });
    const claim = await fundedClaim(ledger);

    expect(await run(t, claim, () => resultOf(claim))).toEqual(paid());
    expect(t.quoteCalls()).toBe(3);
  });

  it('P1 attack: a paid payout naming another quote stops for a human', async () => {
    const t = setup({
      rewrite: (kind, body) => (kind === 'pay' ? { ...body, quoteId: 'qt_other' } : body),
    });
    const claim = await fundedClaim(ledger);

    const failure = await run(t, claim, () => failureOf(claim));

    expect(failure?.type).toBe(NEEDS_ATTENTION.partner);
    expect(await totals(claim)).toMatchObject({ reserved: 1_234_567n, released: 0n });
  });

  it('P1 attack: an enquiry showing another target amount stops for a human', async () => {
    const t = setup({
      partner: { mode: 'strong', fx: FX, timeout: 'drop' },
      rewrite: (kind, body) => (kind === 'enquiry' ? { ...body, targetAmount: '1' } : body),
    });
    const claim = await fundedClaim(ledger);

    const failure = await run(t, claim, () => failureOf(claim));

    expect(failure?.type).toBe(NEEDS_ATTENTION.partner);
    expect(await totals(claim)).toMatchObject({ reserved: 1_234_567n, released: 0n });
  });

  it('P2 attack: a quote for another amount is not bound and nothing is sent', async () => {
    const t = setup({
      rewrite: (kind, body) => (kind === 'quote' ? { ...body, sourceAmount: '7654321' } : body),
    });
    const claim = await fundedClaim(ledger);

    const failure = await run(t, claim, () => failureOf(claim));

    expect(failure?.type).toBe(NEEDS_ATTENTION.partner);
    expect((await fxOf(claim)).quotes).toEqual([]);
    expect(t.payBodies).toEqual([]);
    expect(await totals(claim)).toMatchObject({ reserved: 1_234_567n, released: 0n });
  });
});

/** A setup whose partner quotes outside the band, so the first quote holds the claim. */
function held(options: Setup = {}) {
  const t = setup(options);
  t.partner.setBaseRate(OUTSIDE);
  return t;
}

describe('PayoutWorkflow: holds', { timeout: 60_000 }, () => {
  it('H1 reconfirm with the shown rate → fresh quote inside band → paid once', async () => {
    const t = held();
    const claim = await fundedClaim(ledger);

    const result = await run(t, claim, async () => {
      await untilHeld(claim);
      await reconfirm(claim, String(OUTSIDE));
      return resultOf(claim);
    });

    expect(result).toEqual(paid());
    const fx = await fxOf(claim);
    expect(fx.confirmedRates.map((r) => r.ratePaisePerUsdc)).toEqual([8_500n, OUTSIDE]);
    expect(t.quoteCalls()).toBe(2);
    expect(t.payBodies.map((b) => b.quoteId)).toEqual([t.quoteId(2)]);
  });

  it('H1 a fresh quote outside the new anchor is held again, the TTL still from the first hold', async () => {
    const t = held();
    const claim = await fundedClaim(ledger);

    await run(t, claim, async () => {
      await untilHeld(claim);
      const first = await handleOf(claim).query(payoutStatusQuery);
      t.partner.setBaseRate(8_000n);
      await reconfirm(claim, String(OUTSIDE));
      await untilHeld(claim, '8000');
      const second = await handleOf(claim).query(payoutStatusQuery);
      expect(second.holdEndsAtMs).toBe(first.holdEndsAtMs);
      expect(t.payBodies).toEqual([]);
      await handleOf(claim).terminate('test done');
    });
  });

  it('H3 attack: reconfirm with another rate is rejected with the current one, still held', async () => {
    const t = held();
    const claim = await fundedClaim(ledger);

    await run(t, claim, async () => {
      await untilHeld(claim);
      await expect(reconfirm(claim, CONFIRMED)).rejects.toMatchObject({
        cause: { message: expect.stringContaining(String(OUTSIDE)) },
      });
      await untilHeld(claim);
      expect((await fxOf(claim)).confirmedRates).toHaveLength(1);
      expect(t.quoteCalls()).toBe(1);
      await handleOf(claim).terminate('test done');
    });
  });

  it('H4 decline releases the reserve once and fails the claim, with no pay call', async () => {
    const t = held();
    const claim = await fundedClaim(ledger);

    const result = await run(t, claim, async () => {
      await untilHeld(claim);
      await handleOf(claim).signal(declineSignal);
      await handleOf(claim).signal(declineSignal);
      return resultOf(claim);
    });

    expect(result).toEqual({ outcome: 'fx_declined', payCalls: 0 });
    await expectReleasedUnpaid(claim, 'fx_declined');
    expect(t.payBodies).toEqual([]);
  });

  it('H5 the hold TTL ends: the reserve is released and the claim fails', async () => {
    const t = held({ quotePolicy: { ...DEFAULT_QUOTE_POLICY, holdTtlMs: 1_500 } });
    const claim = await fundedClaim(ledger);

    expect(await run(t, claim, () => resultOf(claim))).toEqual({
      outcome: 'fx_hold_expired',
      payCalls: 0,
    });
    await expectReleasedUnpaid(claim, 'fx_hold_expired');
    expect(t.payBodies).toEqual([]);
  });

  it('H3 attack: a malformed reconfirm is rejected by name, still held', async () => {
    const t = held();
    const claim = await fundedClaim(ledger);

    await run(t, claim, async () => {
      await untilHeld(claim);
      for (const input of [null, {}, { ratePaisePerUsdc: Number(OUTSIDE) }]) {
        await expect(
          handleOf(claim).executeUpdate('reconfirm', { args: [input] }),
        ).rejects.toMatchObject({
          cause: { message: expect.stringContaining('ratePaisePerUsdc') },
        });
      }
      await untilHeld(claim);
      await handleOf(claim).terminate('test done');
    });
  });

  it('H5 after a hold, a quote that never comes ends the claim at the hold end', async () => {
    let down = false;
    const t = held({
      quotePolicy: { ...DEFAULT_QUOTE_POLICY, holdTtlMs: 3_000 },
      rewrite: (kind, body) => {
        if (kind === 'quote' && down) throw new TypeError('fetch failed: the partner is down');
        return body;
      },
    });
    const claim = await fundedClaim(ledger);

    const result = await run(t, claim, async () => {
      await untilHeld(claim);
      down = true;
      await reconfirm(claim, String(OUTSIDE));
      return resultOf(claim);
    });

    expect(result).toEqual({ outcome: 'fx_hold_expired', payCalls: 0 });
    await expectReleasedUnpaid(claim, 'fx_hold_expired');
  });

  it('H1 reconfirm resolves only once the rate is recorded and the hold is left', async () => {
    const t = held();
    const claim = await fundedClaim(ledger);

    await run(t, claim, async () => {
      await untilHeld(claim);
      await reconfirm(claim, String(OUTSIDE));
      expect((await fxOf(claim)).confirmedRates).toHaveLength(2);
      expect(await statusOf(claim)).not.toEqual({ state: 'fx_hold' });
      await resultOf(claim);
    });
  });

  it('H1 reconfirm fails when the rate cannot be recorded', async () => {
    const t = held();
    const claim = await fundedClaim(ledger);

    await run(t, claim, async () => {
      await untilHeld(claim);
      // The key the workflow will use is taken by another rate.
      await ledger.recordConfirmedRate({
        claimId: claim.claimId,
        idempotencyKey: `reconfirm:${claim.claimId}:1`,
        ratePaisePerUsdc: 1n,
      });
      await expect(reconfirm(claim, String(OUTSIDE))).rejects.toMatchObject({
        cause: { message: expect.stringContaining('could not be recorded') },
      });
      expect((await failureOf(claim))?.type).toBe(NEEDS_ATTENTION.posting);
      expect(await statusOf(claim)).toEqual({ state: 'fx_hold' });
    });
  });

  it.each([
    ['alone', false],
    ['with a decline behind it', true],
  ])('attack: a signed paid while held, %s, never releases the reserve', async (_name, also) => {
    const t = held({ quotePolicy: { ...DEFAULT_QUOTE_POLICY, holdTtlMs: 3_000 } });
    const claim = await fundedClaim(ledger);

    const failure = await run(t, claim, async () => {
      await untilHeld(claim);
      await handleOf(claim).signal(partnerEventSignal, { kind: 'paid', payoutId: 'po_mock_1' });
      if (also)
        await handleOf(claim)
          .signal(declineSignal)
          .catch(() => {});
      return failureOf(claim);
    });

    expect(failure?.type).toBe(NEEDS_ATTENTION.partner);
    expect(await statusOf(claim)).toEqual({ state: 'fx_hold' });
    expect(await totals(claim)).toMatchObject({ reserved: 1_234_567n, released: 0n });
    expect(t.payBodies).toEqual([]);
  });

  it('time spent held does not count as waiting for a quote', async () => {
    const t = held({ timing: { ...FAST, stuckAfterMs: 1_500 } });
    const claim = await fundedClaim(ledger);

    await run(t, claim, async () => {
      await untilHeld(claim);
      const heldAt = Date.now();
      await expect.poll(() => Date.now() - heldAt, { timeout: 5_000 }).toBeGreaterThan(2_000);
      await reconfirm(claim, String(OUTSIDE));
      await resultOf(claim);
      expect(await handleOf(claim).query(payoutStatusQuery)).toMatchObject({ stuck: false });
    });
  });

  it('H5 no quote is asked for once the hold has ended', async () => {
    let offsetMs = 0;
    let endsAtMs = 0;
    const t = held({
      partner: { mode: 'strong', fx: FX, now: () => Date.now() + offsetMs },
      quotePolicy: { ...DEFAULT_QUOTE_POLICY, holdTtlMs: 2_500 },
      // The pay call returns after the hold's end, refused because its quote expired.
      beforePayCall: async () => {
        await expect.poll(() => Date.now(), { timeout: 5_000 }).toBeGreaterThan(endsAtMs);
        offsetMs = 120_000;
      },
    });
    const claim = await fundedClaim(ledger);

    const result = await run(t, claim, async () => {
      await untilHeld(claim);
      endsAtMs = Number((await handleOf(claim).query(payoutStatusQuery)).holdEndsAtMs);
      await reconfirm(claim, String(OUTSIDE));
      return resultOf(claim);
    });

    expect(result).toEqual({ outcome: 'fx_hold_expired', payCalls: 1 });
    // Not even scheduled: a request cancelled at once could still reach the partner.
    const history = await handleOf(claim).fetchHistory();
    const requests = (history.events ?? []).filter(
      (event) => event.activityTaskScheduledEventAttributes?.activityType?.name === 'requestQuote',
    );
    expect(requests).toHaveLength(2);
    await expectReleasedUnpaid(claim, 'fx_hold_expired');
  });

  it('H7 while not held, reconfirm is rejected and decline is ignored', async () => {
    const t = setup({ partner: { mode: 'strong', fx: FX, outcome: 'pending' } });
    const claim = await fundedClaim(ledger);

    await run(t, claim, async () => {
      await expect
        .poll(() => handleOf(claim).query(payoutStatusQuery), { timeout: 10_000, interval: 50 })
        .toMatchObject({ phase: 'payout_unknown' });
      await expect(reconfirm(claim, CONFIRMED)).rejects.toMatchObject({
        cause: { message: expect.stringContaining('not held') },
      });
      await handleOf(claim).signal(declineSignal);
      expect(await handleOf(claim).query(payoutStatusQuery)).toMatchObject({
        phase: 'payout_unknown',
      });
      expect(await statusOf(claim)).toEqual({ state: 'payout_unknown' });
      await handleOf(claim).terminate('test done');
    });
  });

  it('H8 a worker restart keeps the hold, its end and the anchor', async () => {
    const t = held();
    const claim = await fundedClaim(ledger);
    const before = await run(t, claim, async () => {
      await untilHeld(claim);
      return handleOf(claim).query(payoutStatusQuery);
    });

    const second = await t.newWorker();
    const result = await second.runUntil(async () => {
      await untilHeld(claim);
      expect(await handleOf(claim).query(payoutStatusQuery)).toEqual(before);
      await reconfirm(claim, String(OUTSIDE));
      return resultOf(claim);
    });

    expect(result).toEqual(paid());
  });
});

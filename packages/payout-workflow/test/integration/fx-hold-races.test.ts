import { createPgLedger, createPgPool, migrate, type Ledger } from '@allowance-vault/ledger';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import {
  bundleWorkflowCode,
  DefaultLogger,
  Runtime,
  type WorkflowBundle,
} from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { declineSignal, reconfirmUpdate } from '../../src/application/fx-consent.js';
import { payoutStatusQuery } from '../../src/application/workflows.js';
import { DEFAULT_QUOTE_POLICY } from '../../src/domain/fx.js';
import type { PayoutClaim, PayoutResult } from '../../src/domain/payout.js';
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

// ADR 0014: cases H2, H6, H9 (plan 05e-2).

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

const FX = { baseRatePaisePerUsdc: 8_500n, spreadBps: 0 };
const CONFIRMED = '8500';
/** One paise beyond the 1 % band under the confirmed rate. */
const OUTSIDE = 8_414n;
/** One paise beyond the 1 % band under OUTSIDE once it is the anchor (floor is 8329.86). */
const OUTSIDE_NEW_ANCHOR = 8_329n;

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
const viewOf = (claim: PayoutClaim) => handleOf(claim).query(payoutStatusQuery);

const untilHeld = (claim: PayoutClaim, rate: bigint) =>
  expect
    .poll(() => viewOf(claim), { timeout: 15_000, interval: 50 })
    .toMatchObject({ phase: 'fx_hold', shownRatePaisePerUsdc: String(rate) });

const reconfirm = (claim: PayoutClaim, rate: bigint) =>
  handleOf(claim).executeUpdate(reconfirmUpdate, {
    args: [{ ratePaisePerUsdc: String(rate) }],
  });

const decline = (claim: PayoutClaim) => handleOf(claim).signal(declineSignal);

/** How many times the workflow scheduled each ledger exit. */
async function exitsOf(claim: PayoutClaim) {
  const history = await handleOf(claim).fetchHistory();
  const names = (history.events ?? []).map(
    (event) => event.activityTaskScheduledEventAttributes?.activityType?.name,
  );
  return {
    releases: names.filter((name) => name === 'releaseClaim').length,
    settles: names.filter((name) => name === 'settleClaim').length,
  };
}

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

/** Exactly one of the two outcomes, with the ledger, the partner and the exits agreeing. */
async function expectOneOutcome(
  t: ReturnType<typeof setup>,
  claim: PayoutClaim,
  outcome: 'paid' | 'fx_declined',
): Promise<void> {
  const paid = outcome === 'paid';
  expect(await resultOf(claim)).toMatchObject({ outcome, payCalls: paid ? 1 : 0 });
  expect(t.payBodies).toHaveLength(paid ? 1 : 0);
  expect(await exitsOf(claim)).toEqual({ releases: paid ? 0 : 1, settles: paid ? 1 : 0 });
  expect(await ledger.periodSummary(claim.scope)).toMatchObject({
    reserved: 0n,
    released: paid ? 1_234_567n : 0n,
    unused: paid ? 8_765_433n : 10_000_000n,
  });
}

describe('PayoutWorkflow: FX hold races', { timeout: 60_000 }, () => {
  it('H2 reconfirm then a move past the new anchor holds again, TTL still from the first hold', async () => {
    const holdTtlMs = 8_000;
    const t = setup({ quotePolicy: { ...DEFAULT_QUOTE_POLICY, holdTtlMs } });
    t.partner.setBaseRate(OUTSIDE);
    const claim = await fundedClaim(ledger);

    await run(t, claim, async () => {
      const publishedAt = Date.now();
      await untilHeld(claim, OUTSIDE);
      const heldAt = Date.now();
      const endsAt = Number((await viewOf(claim)).holdEndsAtMs);
      expect(endsAt).toBeGreaterThanOrEqual(publishedAt + holdTtlMs - 500);
      expect(endsAt).toBeLessThanOrEqual(heldAt + holdTtlMs + 500);

      // Let half the TTL pass, so a restarted TTL would be clearly visible.
      await expect
        .poll(() => Date.now(), { timeout: 10_000, interval: 50 })
        .toBeGreaterThan(endsAt - 4_000);
      t.partner.setBaseRate(OUTSIDE_NEW_ANCHOR);
      await reconfirm(claim, OUTSIDE);
      await untilHeld(claim, OUTSIDE_NEW_ANCHOR);
      expect((await viewOf(claim)).holdEndsAtMs).toBe(endsAt);

      expect(await resultOf(claim)).toEqual({ outcome: 'fx_hold_expired', payCalls: 0 });
      const closedAt = Number((await handleOf(claim).describe()).closeTime?.getTime());
      expect(closedAt).toBeGreaterThanOrEqual(endsAt - 500);
      expect(closedAt).toBeLessThan(endsAt + 2_500);
      expect(t.payBodies).toEqual([]);
      expect(await exitsOf(claim)).toEqual({ releases: 1, settles: 0 });
      expect(await ledger.periodSummary(claim.scope)).toMatchObject({
        reserved: 0n,
        released: 0n,
        unused: 10_000_000n,
      });
    });
  });

  it('H6 repeated reconfirm then repeated decline: the first reconfirm wins, paid once', async () => {
    const t = setup();
    t.partner.setBaseRate(OUTSIDE);
    const claim = await fundedClaim(ledger);

    await run(t, claim, async () => {
      await untilHeld(claim, OUTSIDE);
      const updates = await Promise.allSettled([1, 2, 3].map(() => reconfirm(claim, OUTSIDE)));
      expect(updates.filter((u) => u.status === 'fulfilled')).toHaveLength(1);
      // A decline after the winner may find the workflow already finished.
      await Promise.allSettled([decline(claim), decline(claim)]);

      await expectOneOutcome(t, claim, 'paid');
      const fx = await ledger.claimFx(claim.claimId);
      expect(fx.ok && fx.value.confirmedRates.map((r) => r.ratePaisePerUsdc)).toEqual([
        8_500n,
        OUTSIDE,
      ]);
    });
  });

  it('H6 decline then repeated reconfirm: the decline wins, one release', async () => {
    const t = setup();
    t.partner.setBaseRate(OUTSIDE);
    const claim = await fundedClaim(ledger);

    await run(t, claim, async () => {
      await untilHeld(claim, OUTSIDE);
      await decline(claim);
      const updates = await Promise.allSettled([
        reconfirm(claim, OUTSIDE),
        reconfirm(claim, OUTSIDE),
      ]);
      expect(updates.map((u) => u.status)).toEqual(['rejected', 'rejected']);
      await Promise.allSettled([decline(claim)]);

      await expectOneOutcome(t, claim, 'fx_declined');
    });
  });

  it.each([1, 2, 3, 4, 5])(
    'H6 decline and reconfirm sent at once (round %i): one outcome that matches the winner',
    async () => {
      const t = setup();
      t.partner.setBaseRate(OUTSIDE);
      const claim = await fundedClaim(ledger);

      await run(t, claim, async () => {
        await untilHeld(claim, OUTSIDE);
        const [update] = await Promise.allSettled([reconfirm(claim, OUTSIDE), decline(claim)]);

        const won = update.status === 'fulfilled';
        await expectOneOutcome(t, claim, won ? 'paid' : 'fx_declined');
        const status = await ledger.claimStatus(claim.claimId);
        expect(status.ok && status.value.status.state).toBe(won ? 'paid' : 'failed');
      });
    },
  );

  it('H9 small moves between expired quotes are held once the total passes 1 %', async () => {
    // The partner's clock is behind, so every quote arrives already expired and is re-quoted.
    const moves = [8_466n, 8_432n, 8_400n];
    const t = setup({
      partner: { mode: 'strong', fx: FX, now: () => Date.now() - 120_000 },
      afterQuote: (call) => {
        const next = moves[call - 1];
        if (next !== undefined) t.partner.setBaseRate(next);
      },
    });
    const claim = await fundedClaim(ledger);

    await run(t, claim, async () => {
      await untilHeld(claim, 8_400n);
      expect(t.quoteCalls()).toBe(4);
      expect(t.payBodies).toEqual([]);
      await handleOf(claim).terminate('test done');
    });
  });

  it('H9 small moves across quote_expired re-quotes are held once the total passes 1 %', async () => {
    let offsetMs = 0;
    const moves = [8_466n, 8_432n, 8_400n];
    const t = setup({
      partner: { mode: 'strong', fx: FX, now: () => Date.now() + offsetMs },
      timing: { ...FAST, maxPayCalls: 10 },
      beforePayCall: (call) => {
        const next = moves[call - 1];
        if (next === undefined) return;
        // Each pay call finds its quote expired, after the rate has moved another 0.4 %.
        offsetMs = call * 120_000;
        t.partner.setBaseRate(next);
      },
    });
    const claim = await fundedClaim(ledger);

    await run(t, claim, async () => {
      await untilHeld(claim, 8_400n);
      expect(t.payBodies.map((b) => b.quoteId)).toEqual([t.quoteId(1), t.quoteId(2), t.quoteId(3)]);
      const fx = await ledger.claimFx(claim.claimId);
      expect(fx.ok && fx.value.quotes.map((q) => q.ratePaisePerUsdc)).toEqual([
        8_500n,
        8_466n,
        8_432n,
      ]);
      expect(fx.ok && fx.value.confirmedRates).toHaveLength(1);
      await handleOf(claim).terminate('test done');
    });
  });
});

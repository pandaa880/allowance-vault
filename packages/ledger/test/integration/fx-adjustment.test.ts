import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLedger } from '../../src/application/ledger.js';
import { InvalidAmount } from '../../src/domain/errors.js';
import { MAX_AMOUNT } from '../../src/domain/journal.js';
import { err, ok } from '../../src/domain/result.js';
import { createPgLedger, createPgPool, migrate } from '../../src/index.js';
import { databaseUrl } from '../support/db.js';
import { countOf } from '../support/raw.js';
import {
  CLAIM,
  reversalFixtures,
  valueOf,
  type ClaimFixture,
} from '../support/reversal-fixtures.js';
import { inspect } from '../support/sql.js';

let pool: Pool;
let ledger: ReturnType<typeof createPgLedger>;
let fx: ReturnType<typeof reversalFixtures>;

beforeAll(async () => {
  pool = createPgPool(databaseUrl);
  await migrate(pool);
  ledger = createPgLedger(pool);
  fx = reversalFixtures(ledger);
});
afterAll(async () => {
  await pool.end();
});

/** What is left of the cap after the claim is reserved. */
const HEADROOM = 10n;
const FX_LOSS = 25n;

const adjust = (claim: ClaimFixture, amount: bigint, partnerPayoutId = randomUUID()) =>
  ledger.recordFxAdjustment({ claimId: claim.claimId, partnerPayoutId, amount });

/** A paid claim in a period with `HEADROOM` left, then an fx loss that puts `unused` at -15. */
async function scopeInDeficit() {
  const claim = await fx.paidClaim(CLAIM, CLAIM + HEADROOM);
  valueOf(await adjust(claim, FX_LOSS));
  return claim;
}

describe('recordFxAdjustment', () => {
  it('F1 books a currency difference on a paid claim and may drive `unused` below zero', async () => {
    const claim = await fx.paidClaim(CLAIM, CLAIM + HEADROOM);
    expect((await ledger.periodSummary(claim.scope)).unused).toBe(HEADROOM);
    expect(await adjust(claim, FX_LOSS)).toMatchObject({ ok: true, value: { status: 'created' } });
    expect(await ledger.periodSummary(claim.scope)).toMatchObject({
      fxAdjustment: FX_LOSS,
      unused: HEADROOM - FX_LOSS, // -15
    });
  });

  it('F2 refuses a new reserve while `unused` is below zero', async () => {
    const claim = await scopeInDeficit();
    const next = await fx.openClaimIn(claim.scope, 1n);
    expect(await ledger.reserveClaim(next.posting())).toEqual(
      err({ kind: 'OverCommitted', scope: claim.scope, unusedAfter: HEADROOM - FX_LOSS - 1n }),
    );
  });

  it('F3 while `unused` is below zero, reverseClaim and releaseClaim still succeed', async () => {
    // reverseClaim on another paid claim: the refund leaves `unused` alone, the restore lifts it.
    const other = 77_777n;
    const scope = await fx.fundedScope(CLAIM + other + HEADROOM);
    const first = await fx.openClaimIn(scope, CLAIM);
    const second = await fx.openClaimIn(scope, other);
    await fx.reserveAndPay(first);
    await fx.reserveAndPay(second);
    valueOf(await adjust(first, FX_LOSS)); // unused: 10 - 25 = -15
    expect((await ledger.periodSummary(scope)).unused).toBe(HEADROOM - FX_LOSS);
    expect(await fx.reverse(second)).toEqual(
      ok({ status: 'created', recordedAs: 'reversed', restored: true }),
    );
    expect((await ledger.periodSummary(scope)).unused).toBe(HEADROOM - FX_LOSS + other);

    // releaseClaim of a reserved claim gives its amount back to the cap, so it is allowed too.
    const reservedAmount = 5_000n;
    const scope2 = await fx.fundedScope(CLAIM + reservedAmount + HEADROOM);
    const paid = await fx.openClaimIn(scope2, CLAIM);
    const waiting = await fx.openClaimIn(scope2, reservedAmount);
    await fx.reserveAndPay(paid);
    await fx.reserve(waiting);
    valueOf(await adjust(paid, FX_LOSS));
    expect((await ledger.periodSummary(scope2)).unused).toBe(HEADROOM - FX_LOSS);
    expect(await ledger.releaseClaim(waiting.posting())).toMatchObject({ ok: true });
    expect((await ledger.periodSummary(scope2)).unused).toBe(HEADROOM - FX_LOSS + reservedAmount);
  });

  it('F4 does not carry the deficit into another period', async () => {
    const deficit = await scopeInDeficit();
    expect((await ledger.periodSummary(deficit.scope)).unused).toBeLessThan(0n);
    const next = await fx.openedClaim(CLAIM, CLAIM + HEADROOM);
    expect(await ledger.reserveClaim(next.posting())).toMatchObject({ ok: true });
  });

  it('F5 replays the same payout id: one posting, one fx entry', async () => {
    const claim = await fx.paidClaim(CLAIM, CLAIM + HEADROOM);
    const payoutId = randomUUID();
    valueOf(await adjust(claim, FX_LOSS, payoutId));
    expect(await adjust(claim, FX_LOSS, payoutId)).toMatchObject({
      ok: true,
      value: { status: 'replayed' },
    });
    expect(await countOf(pool, inspect.keyRows, [`fx:${claim.claimId}:${payoutId}`])).toBe(1);
    expect(await countOf(pool, inspect.fxEntriesInScope, [claim.scope])).toBe(1);
    expect(await ledger.periodSummary(claim.scope)).toMatchObject({ fxAdjustment: FX_LOSS });
  });

  it('F6 refuses a claim that is not paid or unknown, and throws for a bad amount', async () => {
    const reserved = await fx.openedClaim();
    await fx.reserve(reserved);
    expect(await adjust(reserved, 10n)).toEqual(
      err({ kind: 'ClaimNotPaid', claimId: reserved.claimId }),
    );

    const claimId = randomUUID();
    expect(
      await ledger.recordFxAdjustment({ claimId, partnerPayoutId: 'p1', amount: 10n }),
    ).toEqual(err({ kind: 'UnknownClaim', claimId }));

    const paid = await fx.paidClaim();
    await expect(adjust(paid, 0n)).rejects.toBeInstanceOf(InvalidAmount);
    await expect(adjust(paid, CLAIM + 1n)).rejects.toBeInstanceOf(InvalidAmount);
  });

  it('F7 replays a recorded adjustment after the claim was reversed, and refuses a changed amount', async () => {
    const claim = await fx.paidClaim(CLAIM, CLAIM + HEADROOM);
    const payoutId = randomUUID();
    const first = valueOf(await adjust(claim, FX_LOSS, payoutId));
    valueOf(await fx.reverse(claim));

    const replay = await adjust(claim, FX_LOSS, payoutId);
    expect(replay).toEqual(ok({ status: 'replayed', txnId: first.txnId }));
    expect(await adjust(claim, FX_LOSS + 1n, payoutId)).toEqual(
      err({ kind: 'IdempotencyConflict', idempotencyKey: `fx:${claim.claimId}:${payoutId}` }),
    );
    // A new payout id on the reversed claim is not a replay: the claim is no longer paid.
    expect(await adjust(claim, FX_LOSS)).toEqual(
      err({ kind: 'ClaimNotPaid', claimId: claim.claimId }),
    );
  });

  it('F8 caps the total of all differences on a claim at the claim amount', async () => {
    const claim = await fx.paidClaim();
    valueOf(await adjust(claim, CLAIM - 1n));
    const before = await ledger.periodSummary(claim.scope);
    const payoutId = randomUUID();

    expect(await adjust(claim, 2n, payoutId)).toEqual(
      err({ kind: 'FxAdjustmentExceedsClaim', claimId: claim.claimId, totalAfter: CLAIM + 1n }),
    );
    expect(await countOf(pool, inspect.keyRows, [`fx:${claim.claimId}:${payoutId}`])).toBe(0);
    expect(await countOf(pool, inspect.fxEntriesInScope, [claim.scope])).toBe(1);
    expect(await ledger.periodSummary(claim.scope)).toEqual(before);

    expect(await adjust(claim, 1n, payoutId)).toMatchObject({
      ok: true,
      value: { status: 'created' },
    });
    expect(await ledger.periodSummary(claim.scope)).toMatchObject({ fxAdjustment: CLAIM });
  });

  it('F9 refuses a new difference after a post-settlement return; an earlier one still replays', async () => {
    const claim = await fx.settledClaim();
    const payoutId = randomUUID();
    const first = valueOf(await adjust(claim, FX_LOSS, payoutId));
    expect(valueOf(await fx.reverse(claim)).recordedAs).toBe('post_settlement_adjustment');

    expect(await adjust(claim, FX_LOSS)).toEqual(
      err({ kind: 'ClaimNotPaid', claimId: claim.claimId }),
    );
    expect(await adjust(claim, FX_LOSS, payoutId)).toEqual(
      ok({ status: 'replayed', txnId: first.txnId }),
    );
  });

  it('F10 checks the range before a connection, and replays before the claim amount', async () => {
    const repo = { withTransaction: vi.fn<() => Promise<never>>() };
    const untouched = createLedger({ repo, newId: randomUUID });
    await expect(
      untouched.recordFxAdjustment({
        claimId: randomUUID(),
        partnerPayoutId: 'p1',
        amount: MAX_AMOUNT + 1n,
      }),
    ).rejects.toBeInstanceOf(InvalidAmount);
    expect(repo.withTransaction).not.toHaveBeenCalled();

    const claim = await fx.paidClaim();
    const payoutId = randomUUID();
    valueOf(await adjust(claim, FX_LOSS, payoutId));
    expect(await adjust(claim, CLAIM + 1n, payoutId)).toEqual(
      err({ kind: 'IdempotencyConflict', idempotencyKey: `fx:${claim.claimId}:${payoutId}` }),
    );
  });

  it('books a difference on a settled claim too', async () => {
    const claim = await fx.settledClaim(CLAIM, CLAIM + HEADROOM);
    expect(await adjust(claim, FX_LOSS)).toMatchObject({ ok: true, value: { status: 'created' } });
    expect(await ledger.periodSummary(claim.scope)).toMatchObject({ fxAdjustment: FX_LOSS });
  });
});

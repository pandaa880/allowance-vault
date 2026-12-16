import { randomUUID } from 'node:crypto';
import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { createLedger } from '../../src/application/ledger.js';
import { InvalidRequest } from '../../src/domain/errors.js';
import {
  ACCOUNT_KINDS,
  summarize,
  type AccountKind,
  type Direction,
  type Totals,
} from '../../src/domain/journal.js';

/**
 * The `restored` account kind and the `refunded` rule (ADR 0014): `restored` is credit-normal, the
 * mirror of `authorized`; a partner reversal refunds the released money, then restores it to the
 * period's cap, and `unused` counts `restored` back in. `refunded` can only be debited.
 */

interface Line {
  readonly kind: AccountKind;
  readonly direction: Direction;
  readonly amount: bigint;
}

const totalsOf = (entries: readonly Line[]): Partial<Record<AccountKind, Totals>> => {
  const totals: Partial<Record<AccountKind, Totals>> = {};
  for (const { kind, direction, amount } of entries) {
    const entry = (totals[kind] ??= { debits: 0n, credits: 0n });
    if (direction === 'debit') entry.debits += amount;
    else entry.credits += amount;
  }
  return totals;
};

const line = (kind: AccountKind, direction: Direction, amount: bigint): Line => ({
  kind,
  direction,
  amount,
});

describe('restored and refunded in the period summary', () => {
  it('J1 a `restored` credit raises `restored` and `unused` by the same amount; a debit lowers both', () => {
    const credited = summarize(totalsOf([line('restored', 'credit', 40n)]));
    expect(credited.restored).toBe(40n);
    expect(credited.unused).toBe(40n);

    const debited = summarize(totalsOf([line('restored', 'debit', 40n)]));
    expect(debited.restored).toBe(-40n);
    expect(debited.unused).toBe(-40n);
  });

  it('J2 fund, reserve, settle, refund, restore: `unused` is back to the funded amount', () => {
    const funded = 1_000_000n;
    const claim = 123_456n;
    const summary = summarize(
      totalsOf([
        line('source', 'debit', funded),
        line('authorized', 'credit', funded),
        // reserve
        line('reserved', 'debit', claim),
        line('source', 'credit', claim),
        // settle
        line('released', 'debit', claim),
        line('reserved', 'credit', claim),
        // refund
        line('released', 'credit', claim),
        line('refunded', 'debit', claim),
        // restore
        line('source', 'debit', claim),
        line('restored', 'credit', claim),
      ]),
    );
    expect(summary).toMatchObject({
      authorized: funded,
      reserved: 0n,
      released: 0n,
      refunded: claim,
      restored: claim,
      unused: funded,
    });
  });

  it('J3 whenever every other account nets non-negative and restored <= refunded, unused <= authorized', () => {
    const amounts = fc.array(fc.bigInt({ min: 1n, max: 10n ** 12n }), { maxLength: 6 });
    // Debit-normal accounts: a list of debits and a sub-list of them credited back, so the net
    // (debits minus credits) is never negative.
    const debitNormal = (kind: AccountKind) =>
      amounts.chain((debits) =>
        fc
          .subarray(debits)
          .map((credits) => [
            ...debits.map((a) => line(kind, 'debit', a)),
            ...credits.map((a) => line(kind, 'credit', a)),
          ]),
      );
    const anyLines = (kind: AccountKind) =>
      fc
        .tuple(amounts, amounts)
        .map(([debits, credits]) => [
          ...debits.map((a) => line(kind, 'debit', a)),
          ...credits.map((a) => line(kind, 'credit', a)),
        ]);

    fc.assert(
      fc.property(
        fc.tuple(
          debitNormal('reserved'),
          debitNormal('released'),
          debitNormal('fx_adjustment'),
          anyLines('authorized'),
          anyLines('source'),
          debitNormal('refunded'),
          fc.nat(100),
          amounts,
          amounts,
        ),
        ([reserved, released, fxAdj, authorized, source, refunded, share, extra, taken]) => {
          const refundedTotal = refunded.reduce(
            (sum, l) => sum + (l.direction === 'debit' ? l.amount : -l.amount),
            0n,
          );
          // `restored` nets to at most `refunded`: each extra amount is credited and debited back,
          // then a share of `refunded` is credited on top. Unpaired debits only lower the net.
          const restoredNet = (refundedTotal * BigInt(share)) / 100n;
          const restored = [
            ...extra.flatMap((a) => [line('restored', 'credit', a), line('restored', 'debit', a)]),
            ...(restoredNet > 0n ? [line('restored', 'credit', restoredNet)] : []),
            ...taken.map((a) => line('restored', 'debit', a)),
          ];
          const summary = summarize(
            totalsOf([
              ...reserved,
              ...released,
              ...fxAdj,
              ...authorized,
              ...source,
              ...refunded,
              ...restored,
            ]),
          );
          expect(summary.restored).toBeLessThanOrEqual(summary.refunded);
          expect(summary.unused).toBeLessThanOrEqual(summary.authorized);
        },
      ),
    );
  });

  it('J4 a posting that credits `refunded` is refused as InvalidRequest, whatever the amount and other entries', async () => {
    const repo = { withTransaction: vi.fn<() => Promise<never>>() };
    const ledger = createLedger({ repo, newId: randomUUID });
    const otherKinds = ACCOUNT_KINDS.filter((kind) => kind !== 'source' && kind !== 'refunded');
    await fc.assert(
      fc.asyncProperty(
        fc.bigInt({ min: 1n, max: 10n ** 15n }),
        fc.constantFrom(...otherKinds),
        fc.bigInt({ min: 1n, max: 10n ** 15n }),
        async (amount, otherKind, otherAmount) => {
          // Balanced on purpose, so only the `refunded` rule can be what refuses it.
          const request = {
            idempotencyKey: randomUUID(),
            kind: 'refund',
            claimId: null,
            currency: 'USDC',
            entries: [
              { account: { scope: 'p', kind: 'source' }, direction: 'debit', amount },
              { account: { scope: 'p', kind: 'refunded' }, direction: 'credit', amount },
              { account: { scope: 'p', kind: otherKind }, direction: 'debit', amount: otherAmount },
              { account: { scope: 'p', kind: 'source' }, direction: 'credit', amount: otherAmount },
            ],
          };
          await expect(ledger.postTransaction(request)).rejects.toBeInstanceOf(InvalidRequest);
        },
      ),
    );
    expect(repo.withTransaction).not.toHaveBeenCalled();
  });

  it('`unused` is the closed formula over the six kinds', () => {
    const big = fc.bigInt({ min: 0n, max: 10n ** 15n });
    fc.assert(
      fc.property(
        fc.record({
          authorized: big,
          reserved: big,
          released: big,
          refunded: big,
          fxAdjustment: big,
          restored: big,
        }),
        ({ authorized, reserved, released, refunded, fxAdjustment, restored }) => {
          const summary = summarize({
            authorized: { debits: 0n, credits: authorized },
            reserved: { debits: reserved, credits: 0n },
            released: { debits: released, credits: 0n },
            refunded: { debits: refunded, credits: 0n },
            fx_adjustment: { debits: fxAdjustment, credits: 0n },
            restored: { debits: 0n, credits: restored },
          });
          expect(summary.unused).toBe(
            authorized - reserved - released - refunded - fxAdjustment + restored,
          );
        },
      ),
    );
  });

  it('`restored` is one distinct account kind, and 0 when there are no entries on it', () => {
    expect(ACCOUNT_KINDS.filter((kind) => kind === 'restored')).toHaveLength(1);
    const summary = summarize(totalsOf([line('authorized', 'credit', 5n)]));
    expect(summary.restored).toBe(0n);
    expect(summary.unused).toBe(5n);
  });
});

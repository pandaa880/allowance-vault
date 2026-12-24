import { describe, expect, it } from 'vitest';
import { claim, current, NOW, outcome, run } from '../support/fixtures.js';

const auto = { verdict: 'auto', reasons: [] };
/** The request is 100; the ledger says 150 is unused. */
const withCap = (...extra: ReturnType<typeof claim>[]) =>
  outcome(run({ facts: { unusedCap: 150n, claims: [claim(), ...extra] } }));

const unreserved = (amount: bigint) => current({ amount, status: null, hasReserve: false });

const pending = current({ amount: 50n, status: null, hasReserve: false });

describe('what the facts count', () => {
  it('F1 a permitted claim with no ledger status and no reserve reduces unused cap', () => {
    expect(withCap(unreserved(50n))).toEqual(auto);
    expect(withCap(unreserved(51n))).toEqual({ verdict: 'deny', reasons: ['over_cap'] });
  });

  it('F2 a claim with a reserve is not subtracted again', () => {
    expect(withCap(current({ amount: 500n, status: 'reserved', hasReserve: true }))).toEqual(auto);
  });

  it('F3 a failed claim is not counted anywhere', () => {
    const failed = current({
      amount: 5000n,
      status: 'failed',
      hasReserve: false,
      permittedAt: NOW,
    });
    expect(withCap(failed)).toEqual(auto);
    expect(withCap({ ...failed, amount: 100n })).toEqual(auto);
  });

  it('F4 a claim of another period reduces neither cap nor recipient total', () => {
    const old = current({ period: '2026-11', amount: 5000n, status: null, hasReserve: false });
    expect(withCap(old)).toEqual(auto);
  });

  it('F4 a claim of another period still counts for duplicate', () => {
    const old = current({ period: '2026-11', amount: 100n, permittedAt: NOW - 1000 });
    expect(withCap(old)).toEqual({ verdict: 'needs_approval', reasons: ['duplicate'] });
  });

  it.each(['reversed', 'settled'] as const)(
    'F5 a reversed claim (%s) counts for totals and duplicate, not as earlier paid',
    (status) => {
      const claims = [current({ amount: 1901n, status, reversed: true })];
      expect(run({ facts: { claims } }).reasons).toEqual([
        'no_earlier_payout',
        'over_recipient_limit',
      ]);
      const recent = [current({ amount: 100n, status, reversed: true, permittedAt: NOW })];
      expect(run({ facts: { claims: recent } }).reasons).toEqual([
        'duplicate',
        'no_earlier_payout',
      ]);
    },
  );

  it('F6 the same claim id listed twice is counted once', () => {
    expect(withCap(pending, pending)).toEqual(auto);
    const half = current({ amount: 1000n });
    expect(outcome(run({ facts: { claims: [claim(), half, half] } }))).toEqual(auto);
  });
});

describe('a permitted claim the ledger has not heard of', () => {
  const unheard = { status: null, hasReserve: false } as const;

  it('F1 counts towards the recipient total', () => {
    const claims = [claim(), current({ ...unheard, amount: 1901n })];
    expect(run({ facts: { claims } }).reasons).toEqual(['over_recipient_limit']);
  });

  it('F1 is a duplicate of the same amount, from an earlier period too', () => {
    const recent = current({
      ...unheard,
      amount: 100n,
      period: '2026-12',
      permittedAt: NOW - 1000,
    });
    const claims = [claim(), recent];
    expect(run({ facts: { claims } }).reasons).toEqual(['duplicate']);
  });
});

import type { ChainEvent } from '@allowance-vault/events/chain';
import { ledgerClaimId } from '@allowance-vault/payout-workflow';
import { describe, expect, it } from 'vitest';
import {
  createChainClaims,
  createClaimDetails,
  createCurrentScope,
} from '../../src/application/chain-ports.js';
import { created, event, LENGTH, newAddress, requested, START } from '../support/history.js';

function store(trusted = true) {
  const allowance = newAddress();
  const claim = newAddress();
  const events = [created(allowance, 500n)];
  const source = {
    allowances: async () => [
      { address: allowance, cursor: null, trusted, matchedAt: 1, ageMs: 1, trackedAgeMs: 1 },
    ],
    events: async () => events,
    claimEvents: async () => events.filter((e) => 'claim' in e.body.data),
  };
  return { allowance, claim, events, source };
}

describe('the ending of a claim', () => {
  it.each([
    ['ClaimRefunded', 'refunded'],
    ['ClaimRejected', 'rejected'],
    ['ClaimCancelled', 'cancelled'],
    ['ClaimExpired', 'expired'],
  ] as const)('reads %s as %s', async (name, ending) => {
    const t = store();
    t.events.push(event(t.allowance, name, { claim: t.claim }));
    expect(await createChainClaims(t.source).ending(t.claim)).toBe(ending);
  });

  it('is not known from an allowance we do not trust', async () => {
    const t = store(false);
    t.events.push(event(t.allowance, 'ClaimCancelled', { claim: t.claim }));
    expect(await createChainClaims(t.source).ending(t.claim)).toBeNull();
  });

  it('is not read into a closed account', async () => {
    const t = store();
    t.events.push(event(t.allowance, 'ClaimClosed', { claim: t.claim }));
    expect(await createChainClaims(t.source).ending(t.claim)).toBeNull();
  });
});

describe('the details of a claim', () => {
  it('are asked for by the biller hash of the stored request', async () => {
    const t = store();
    const billerHash = new Uint8Array(32).fill(9);
    t.events.push(requested({ allowance: t.allowance, claim: t.claim, billerHash }));
    const asked: unknown[] = [];
    const found = await createClaimDetails(t.source, {
      find: async (...key) => {
        asked.push(key);
        return { details: 'upi:x', saltHex: 'ab', confirmedRate: '8469' };
      },
    }).find(t.claim);

    expect(asked).toEqual([[t.claim, billerHash]]);
    expect(found).toEqual({ details: 'upi:x', saltHex: 'ab' });
  });

  it('are unknown without the request', async () => {
    const t = store();
    const details = createClaimDetails(t.source, { find: async () => null });
    expect(await details.find(t.claim)).toBeNull();
  });
});

/** A claim of another allowance counted in a period, for what that period says of the time. */
const used = (periodIndex: bigint, slot: bigint) =>
  requested({ allowance: newAddress(), claim: newAddress(), periodIndex, slot });

describe('the scope a reversal is booked against', () => {
  const PERIOD = 2n;
  const BEGINS = START + PERIOD * LENGTH;

  /** A claim of period 2, refunded at `time`. */
  function refunded(time: bigint, more: ChainEvent[] = []) {
    const t = store();
    t.events.push(
      requested({ allowance: t.allowance, claim: t.claim, periodIndex: PERIOD }),
      event(t.allowance, 'ClaimRefunded', { claim: t.claim, time }, 200n),
      ...more,
    );
    const scope = `${t.allowance}:p${PERIOD}`;
    const current = createCurrentScope(t.source)({ claimId: ledgerClaimId(t.claim), scope });
    return { ...t, current };
  }

  it('is the claim`s own for a refund in its period, however late it is booked', async () => {
    const t = refunded(BEGINS + LENGTH - 1n);
    expect(await t.current).toBe(`${t.allowance}:p2`);
  });

  it('is the period of the refund, where that is a later one', async () => {
    const t = refunded(BEGINS + LENGTH);
    expect(await t.current).toBe(`${t.allowance}:p3`);
  });

  it('counts a period already used when the refund was made, and none used after it', async () => {
    const before = refunded(BEGINS, [used(4n, 150n)]);
    const after = refunded(BEGINS, [used(4n, 201n)]);

    expect(await before.current).toBe(`${before.allowance}:p4`);
    expect(await after.current).toBe(`${after.allowance}:p2`);
  });

  it('is not known until the refund is stored', async () => {
    const t = store();
    t.events.push(requested({ allowance: t.allowance, claim: t.claim }));
    const current = createCurrentScope(t.source);
    await expect(
      current({ claimId: ledgerClaimId(t.claim), scope: `${t.allowance}:p0` }),
    ).rejects.toThrow('no refund is stored for the claim yet');
  });

  it('is refused for a scope that is not a claim`s', async () => {
    const current = createCurrentScope(store().source);
    await expect(
      current({ claimId: ledgerClaimId(newAddress()), scope: 'beneficiary-1:2026-12' }),
    ).rejects.toThrow('not the scope of a claim');
  });
});

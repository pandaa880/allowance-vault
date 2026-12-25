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

const scopeAt = (seconds: bigint, t: ReturnType<typeof store>) =>
  createCurrentScope(t.source, () => Number(seconds) * 1000)({ scope: `${t.allowance}:p0` });

describe('the current scope', () => {
  it('is the period now running', async () => {
    const t = store();
    expect(await scopeAt(START + 2n * LENGTH, t)).toBe(`${t.allowance}:p2`);
    expect(await scopeAt(START + 2n * LENGTH - 1n, t)).toBe(`${t.allowance}:p1`);
  });

  it('is never earlier than a period already used', async () => {
    const t = store();
    t.events.push(requested({ allowance: t.allowance, claim: t.claim, periodIndex: 3n }));
    expect(await scopeAt(START, t)).toBe(`${t.allowance}:p3`);
  });

  it('is refused for a scope that is not a claim`s', async () => {
    const current = createCurrentScope(store().source, () => 0);
    await expect(current({ scope: 'beneficiary-1:2026-12' })).rejects.toThrow(
      'not the scope of a claim',
    );
  });
});

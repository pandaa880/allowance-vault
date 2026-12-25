import * as vault from '@allowance-vault/client';
import type { ChainEvent, TrackedAllowance } from '@allowance-vault/events/chain';
import { ledgerClaimId } from '@allowance-vault/payout-workflow';
import { none, some, type Address } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import {
  approved,
  created,
  event,
  newAddress,
  requested,
  START,
} from '../../../vault-service/test/support/history.js';
import { createChainFacts } from '../../src/infrastructure/event-chain-facts.js';

const NOW = 1_800_000_000_000;
const attester = newAddress();
const at = (seconds: bigint): number => Number(START + seconds) * 1000;

const tracked = (address: Address, change: Partial<TrackedAllowance> = {}): TrackedAllowance => ({
  address,
  cursor: null,
  trusted: true,
  matchedAt: 1,
  ageMs: 2_000,
  trackedAgeMs: 9_000,
  ...change,
});

const route = (
  allowance: Address,
  address: Address,
  kind: vault.RouteKind,
  key: Address | null,
  name: 'RouteAdded' | 'RouteApplied' = 'RouteAdded',
) =>
  event(allowance, name, {
    route: address,
    kind,
    attester: key === null ? none() : some(key),
    time: START,
  });

/** A claim asked for on `on`, approved, followed by the named events one second apart. */
function claim(
  allowance: Address,
  on: Address,
  number: bigint,
  ...after: ReadonlyArray<Parameters<typeof event>[1]>
) {
  const address = newAddress();
  const data = { allowance, claim: address, route: on, number };
  const events = [
    requested(data),
    approved(data),
    ...after.map((name, i) =>
      event(allowance, name, { claim: address, time: START + BigInt(i + 1) }),
    ),
  ];
  return { address, events };
}

function source(
  allowances: ReadonlyArray<readonly TrackedAllowance[]>,
  events: ReadonlyArray<ChainEvent>,
) {
  let reads = 0;
  return createChainFacts(
    {
      allowances: async () => [...(allowances[Math.min(reads++, allowances.length - 1)] ?? [])],
      events: async (address) => events.filter((e) => e.allowance === address),
    },
    { attester, now: () => NOW },
  );
}

describe('the chain facts from stored events', () => {
  const allowance = newAddress();
  const [ours, wallet, foreign, later, unknown] = [1, 2, 3, 4, 5].map(newAddress);
  if (!ours || !wallet || !foreign || !later || !unknown) throw new Error('no addresses');
  const { AdBankWire, Wallet, Rda } = vault.RouteKind;

  it('gives our partner`s claims with their times, and counts wallet claims', async () => {
    const paid = claim(allowance, ours, 0n, 'ClaimReleased', 'PayoutConfirmed');
    const refunded = claim(allowance, ours, 1n, 'ClaimReleased', 'PayoutFailed', 'ClaimRefunded');
    const cancelled = claim(allowance, later, 2n, 'ClaimCancelled');
    const walletClaim = claim(allowance, wallet, 3n, 'ClaimReleased');
    const another = claim(allowance, foreign, 4n, 'ClaimReleased');
    const unrouted = claim(allowance, unknown, 5n);
    const events = [
      created(allowance, 500n),
      route(allowance, ours, AdBankWire, attester),
      route(allowance, wallet, Wallet, null),
      route(allowance, foreign, AdBankWire, newAddress()),
      route(allowance, later, Rda, attester, 'RouteApplied'),
      ...[paid, refunded, cancelled, walletClaim, another, unrouted].flatMap((c) => c.events),
    ];

    const facts = await source([[tracked(allowance)]], events).facts();

    expect(facts.walletClaims).toBe(1);
    expect(facts.claims.map((c) => c.claimAddress)).toEqual(
      [paid, refunded, cancelled, unrouted].map((c) => c.address),
    );
    expect(facts.claims[0]).toEqual({
      claimAddress: paid.address,
      claimId: ledgerClaimId(paid.address),
      allowance,
      amount: 120n,
      requestedAt: at(0n),
      releasedAt: at(1n),
      confirmedAt: at(2n),
      payoutFailedAt: null,
      refundedAt: null,
      uncapturedAt: null,
    });
    expect(facts.claims[1]).toMatchObject({
      releasedAt: at(1n),
      payoutFailedAt: at(2n),
      refundedAt: at(3n),
      uncapturedAt: null,
    });
    expect(facts.claims[2]).toMatchObject({ releasedAt: null, uncapturedAt: at(1n) });
    // The age is the database's, taken off our own clock.
    expect(facts.allowances).toEqual([
      { address: allowance, trusted: true, matchedAt: NOW - 2_000 },
    ]);
  });

  it.each([
    ['before the events are read', [tracked(allowance, { trusted: false }), tracked(allowance)]],
    ['while they are read', [tracked(allowance), tracked(allowance, { trusted: false })]],
  ])('does not trust an allowance distrusted %s', async (_when, [first, second]) => {
    if (!first || !second) throw new Error('two reads');
    const facts = await source([[first], [second]], []).facts();
    expect(facts.allowances).toMatchObject([{ trusted: false }]);
  });

  it('says when an allowance never matched', async () => {
    const never = tracked(allowance, { trusted: false, matchedAt: null, ageMs: null });
    const facts = await source([[never]], []).facts();
    expect(facts.allowances).toMatchObject([{ matchedAt: null }]);
  });
});

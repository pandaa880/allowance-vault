// The chain's side of a report, from the stored events (ADR 0019, point 1): no RPC call.
import {
  claimsOf,
  PARTNER_KINDS,
  type ChainEvent,
  type ClaimHistory,
  type EventName,
  type EventStore,
} from '@allowance-vault/events/chain';
import { ledgerClaimId } from '@allowance-vault/payout-workflow';
import { isSome, type Address } from '@solana/kit';
import type { ChainSource } from '../application/run-reconciliation.js';
import type { ChainAllowance, ChainClaim } from '../domain/chain.js';

export interface ChainFactsOptions {
  /** The partner's key on its routes. */
  readonly attester: Address;
  /** Unix ms, the clock the report's window is judged by. */
  readonly now: () => number;
}

type Whose = 'ours' | 'wallet' | 'another';

/**
 * Whose each route is. A route whose addition is not among the events is treated as ours: a claim
 * on it is then compared, rather than left out unseen.
 */
function routeOwners(events: ReadonlyArray<ChainEvent>, attester: Address): Map<Address, Whose> {
  const owners = new Map<Address, Whose>();
  for (const { body } of events) {
    if (body.name !== 'RouteAdded' && body.name !== 'RouteApplied') continue;
    const { route, kind } = body.data;
    const partner = isSome(body.data.attester) ? body.data.attester.value : null;
    const theirs = partner === attester ? 'ours' : 'another';
    owners.set(route, PARTNER_KINDS.has(kind) ? theirs : 'wallet');
  }
  return owners;
}

/** When the claim's event of this name happened, unix ms; `null` if there is none. */
type TimeOf = (name: EventName) => number | null;

function timesOf(events: ReadonlyArray<ChainEvent>): Map<Address, TimeOf> {
  const byClaim = Map.groupBy(events, ({ body }) =>
    'claim' in body.data ? body.data.claim : undefined,
  );
  return new Map(
    [...byClaim].flatMap(([claim, own]) => {
      if (claim === undefined) return [];
      const timeOf: TimeOf = (name) => {
        const data = own.find(({ body }) => body.name === name)?.body.data;
        return data && 'time' in data ? Number(data.time) * 1000 : null;
      };
      return [[claim, timeOf] as const];
    }),
  );
}

function chainClaim(claim: ClaimHistory, timeOf: TimeOf): ChainClaim {
  const requestedAt = timeOf('ClaimRequested');
  if (requestedAt === null) throw new Error(`claim ${claim.address} has no request time`);
  const uncaptured = claim.ending !== null && claim.ending !== 'refunded';
  return {
    claimAddress: claim.address,
    claimId: ledgerClaimId(claim.address),
    allowance: claim.allowance,
    amount: claim.amount,
    requestedAt,
    releasedAt: timeOf('ClaimReleased'),
    confirmedAt: timeOf('PayoutConfirmed'),
    payoutFailedAt: timeOf('PayoutFailed'),
    refundedAt: timeOf('ClaimRefunded'),
    uncapturedAt: uncaptured
      ? (timeOf('ClaimRejected') ?? timeOf('ClaimCancelled') ?? timeOf('ClaimExpired'))
      : null,
  };
}

function allowanceClaims(events: ReadonlyArray<ChainEvent>, attester: Address) {
  const owners = routeOwners(events, attester);
  const times = timesOf(events);
  const claims = claimsOf(events);
  const ownerOf = (claim: ClaimHistory): Whose => owners.get(claim.route) ?? 'ours';
  return {
    walletClaims: claims.filter((claim) => ownerOf(claim) === 'wallet').length,
    ours: claims
      .filter((claim) => ownerOf(claim) === 'ours')
      .map((claim) => chainClaim(claim, times.get(claim.address) ?? (() => null))),
  };
}

export function createChainFacts(
  store: Pick<EventStore, 'allowances' | 'events'>,
  { attester, now }: ChainFactsOptions,
): ChainSource {
  return {
    async facts() {
      // The match is read before the events, so that the events hold all it speaks for. Its age is
      // the database's, taken from our own clock as it was before the query.
      const readAt = now();
      const first = await store.allowances();
      const read = [];
      for (const { address } of first) {
        read.push(allowanceClaims(await store.events(address), attester));
      }
      // And trust after them as well: a sweep may have taken it back meanwhile.
      const still = new Set(
        (await store.allowances()).filter((a) => a.trusted).map((a) => a.address),
      );
      const allowances: ChainAllowance[] = first.map(({ address, trusted, ageMs, matchedAt }) => ({
        address,
        trusted: trusted && still.has(address),
        matchedAt: matchedAt === null || ageMs === null ? null : readAt - ageMs,
      }));
      return {
        allowances,
        claims: read.flatMap((allowance) => allowance.ours),
        walletClaims: read.reduce((sum, allowance) => sum + allowance.walletClaims, 0),
      };
    },
  };
}

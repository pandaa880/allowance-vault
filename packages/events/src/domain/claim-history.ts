// What the stored events say about each claim of an allowance. Their order is not used
// (ADR 0018, point 9). Pure.
import { RouteKind } from '@allowance-vault/client';
import type { Address, ReadonlyUint8Array } from '@solana/kit';
import type { ChainEvent } from './chain-events.js';

/** The program's partner routes, by name: a kind added later is not taken for one. */
export const PARTNER_KINDS: ReadonlySet<RouteKind> = new Set([
  RouteKind.AdBankWire,
  RouteKind.Rda,
  RouteKind.Mtss,
]);

/** How a claim on chain can be over. */
export type ClaimEnding = 'rejected' | 'cancelled' | 'expired' | 'refunded';

export interface Approval {
  readonly slot: bigint;
  /** Unix seconds; the guardian's approval starts it again. */
  readonly expiresAt: bigint;
  readonly amount: bigint;
  readonly billerHash: ReadonlyUint8Array;
}

export interface ClaimHistory {
  readonly address: Address;
  readonly allowance: Address;
  readonly number: bigint;
  readonly route: Address;
  readonly amount: bigint;
  readonly billerHash: ReadonlyUint8Array;
  readonly periodIndex: bigint;
  readonly rulesVersion: bigint;
  readonly requested: { readonly slot: bigint; readonly expiresAt: bigint };
  readonly approved: Approval | null;
  /** The slot the USDC left the vault in. */
  readonly releasedSlot: bigint | null;
  readonly ending: ClaimEnding | null;
  /** The account is gone. Not an ending: the event of how it ended says that. */
  readonly closed: boolean;
}

/** A refund first: it follows a release, and nothing follows it. */
const ENDINGS = [
  ['ClaimRefunded', 'refunded'],
  ['ClaimRejected', 'rejected'],
  ['ClaimCancelled', 'cancelled'],
  ['ClaimExpired', 'expired'],
] as const;

export function endingOf(events: ReadonlyArray<ChainEvent>): ClaimEnding | null {
  const names = new Set(events.map((event) => event.body.name));
  return ENDINGS.find(([name]) => names.has(name))?.[1] ?? null;
}

const claimOf = ({ body }: ChainEvent): Address | undefined =>
  'claim' in body.data ? body.data.claim : undefined;

function approvalOf(events: ReadonlyArray<ChainEvent>): Approval | null {
  for (const { slot, body } of events) {
    if (body.name !== 'ClaimApproved') continue;
    const { expiresAt, amount, billerHash } = body.data;
    return { slot, expiresAt, amount, billerHash };
  }
  return null;
}

/** `undefined` for a claim whose request we do not hold. */
function historyOf(events: ReadonlyArray<ChainEvent>): ClaimHistory | undefined {
  for (const { slot, body } of events) {
    if (body.name !== 'ClaimRequested') continue;
    const { data } = body;
    return {
      address: data.claim,
      allowance: data.allowance,
      number: data.number,
      route: data.route,
      amount: data.amount,
      billerHash: data.billerHash,
      periodIndex: data.periodIndex,
      rulesVersion: data.rulesVersion,
      requested: { slot, expiresAt: data.expiresAt },
      approved: approvalOf(events),
      releasedSlot: events.find((e) => e.body.name === 'ClaimReleased')?.slot ?? null,
      ending: endingOf(events),
      closed: events.some((e) => e.body.name === 'ClaimClosed'),
    };
  }
  return undefined;
}

export function claimsOf(events: ReadonlyArray<ChainEvent>): ClaimHistory[] {
  const byClaim = Map.groupBy(events, claimOf);
  byClaim.delete(undefined);
  return [...byClaim.values()].flatMap((own) => historyOf(own) ?? []);
}

/** The newest version any event names; an allowance starts with 1. */
export function rulesVersionOf(events: ReadonlyArray<ChainEvent>): bigint {
  let newest = 1n;
  for (const { body } of events) {
    if ('rulesVersion' in body.data && body.data.rulesVersion > newest) {
      newest = body.data.rulesVersion;
    }
  }
  return newest;
}

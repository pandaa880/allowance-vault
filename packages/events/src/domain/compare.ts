// The sweep's comparison of stored events with the accounts (ADR 0018, point 7). Pure.
import type { ClaimState } from '@allowance-vault/client';
import type { ChainEvent, ChainEventBody, EventName } from './chain-events.js';
import { claimState } from './claim-state.js';

type Seen = Pick<ChainEvent, 'slot' | 'body'>;

export interface ChainAccounts {
  readonly nextClaim: bigint;
  readonly rulesVersion: bigint;
  readonly trackedFunds: bigint;
  /** By claim number; `null` where there is no claim account. */
  readonly claims: ReadonlyMap<bigint, ClaimState | null>;
}

export type Difference =
  /** Not exactly one creation: the start of the history is missing. */
  | { readonly name: 'creation'; readonly events: number }
  /** The node no longer lists the transaction we read last. */
  | { readonly name: 'cursor_lost' }
  | { readonly name: 'rules_version'; readonly chain: bigint; readonly events: bigint }
  | { readonly name: 'tracked_funds'; readonly chain: bigint; readonly events: bigint[] }
  | { readonly name: 'claim_count'; readonly chain: bigint; readonly events: bigint }
  | { readonly name: 'claim_missing'; readonly number: bigint }
  /** Closed in a state its events do not lead to. */
  | {
      readonly name: 'closed_claim';
      readonly number: bigint;
      readonly chain: ClaimState;
      readonly events: ClaimState | undefined;
    }
  | {
      readonly name: 'claim_state';
      readonly number: bigint;
      readonly chain: ClaimState;
      readonly events: ClaimState | undefined;
    };

/** An allowance is created with version 1. */
const FIRST_RULES_VERSION = 1n;

const numberOf = (body: ChainEventBody): bigint | undefined =>
  'claim' in body.data ? body.data.number : undefined;

/** The claims whose account should still be there: all so far, less those closed. */
export function openClaimNumbers(events: ReadonlyArray<Seen>, nextClaim: bigint): bigint[] {
  const closed = new Set(
    events.flatMap(({ body }) => (body.name === 'ClaimClosed' ? [body.data.number] : [])),
  );
  const open: bigint[] = [];
  for (let number = 0n; number < nextClaim; number += 1n) {
    if (!closed.has(number)) open.push(number);
  }
  return open;
}

function creation(events: ReadonlyArray<Seen>): Difference[] {
  const count = events.filter(({ body }) => body.name === 'AllowanceCreated').length;
  return count === 1 ? [] : [{ name: 'creation', events: count }];
}

function rulesVersion(events: ReadonlyArray<Seen>, chain: bigint): Difference[] {
  let newest = FIRST_RULES_VERSION;
  for (const { body } of events) {
    if ('rulesVersion' in body.data && body.data.rulesVersion > newest) {
      newest = body.data.rulesVersion;
    }
  }
  return newest === chain ? [] : [{ name: 'rules_version', chain, events: newest }];
}

/** Any value of the newest slot that has one: the order within a slot is not relied on. */
function trackedFunds(events: ReadonlyArray<Seen>, chain: bigint): Difference[] {
  let slot = -1n;
  let values = [0n];
  for (const event of events) {
    if (!('trackedFunds' in event.body.data) || event.slot < slot) continue;
    if (event.slot > slot) values = [];
    slot = event.slot;
    values.push(event.body.data.trackedFunds);
  }
  return values.includes(chain) ? [] : [{ name: 'tracked_funds', chain, events: values }];
}

function claimCount(events: ReadonlyArray<Seen>, chain: bigint): Difference[] {
  const requested = new Set(
    events.flatMap(({ body }) => (body.name === 'ClaimRequested' ? [body.data.number] : [])),
  );
  const count = BigInt(requested.size);
  const inRange = [...requested].every((number) => number < chain);
  return count === chain && inRange ? [] : [{ name: 'claim_count', chain, events: count }];
}

function namesByClaim(events: ReadonlyArray<Seen>): Map<bigint, EventName[]> {
  const byClaim = new Map<bigint, EventName[]>();
  for (const { body } of events) {
    const number = numberOf(body);
    if (number === undefined) continue;
    byClaim.set(number, [...(byClaim.get(number) ?? []), body.name]);
  }
  return byClaim;
}

/** The account is gone, and its closing event says what state it was in. */
function closedClaims(events: ReadonlyArray<Seen>): Difference[] {
  const byClaim = namesByClaim(events);
  return events.flatMap(({ body }): Difference[] => {
    if (body.name !== 'ClaimClosed') return [];
    const { number, state: chain } = body.data;
    const state = claimState(byClaim.get(number) ?? []);
    return state === chain ? [] : [{ name: 'closed_claim', number, chain, events: state }];
  });
}

function claimStates(events: ReadonlyArray<Seen>, accounts: ChainAccounts): Difference[] {
  const byClaim = namesByClaim(events);
  return openClaimNumbers(events, accounts.nextClaim).flatMap((number): Difference[] => {
    const chain = accounts.claims.get(number) ?? null;
    if (chain === null) return [{ name: 'claim_missing', number }];
    const state = claimState(byClaim.get(number) ?? []);
    return state === chain ? [] : [{ name: 'claim_state', number, chain, events: state }];
  });
}

export function compareWithChain(
  events: ReadonlyArray<Seen>,
  accounts: ChainAccounts,
): Difference[] {
  return [
    ...creation(events),
    ...rulesVersion(events, accounts.rulesVersion),
    ...trackedFunds(events, accounts.trackedFunds),
    ...claimCount(events, accounts.nextClaim),
    ...claimStates(events, accounts),
    ...closedClaims(events),
  ];
}

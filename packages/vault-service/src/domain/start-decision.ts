// Whether to start a payout for a claim (ADR 0018, part B, point 3). When in doubt it does not
// start: nothing here can be undone by a later pass, since a claim is started once. Pure.
import type { ClaimHistory } from '@allowance-vault/events/chain';
import { isFinal, MAX_AMOUNT, type ClaimState, type FailureReason } from '@allowance-vault/ledger';
import {
  chainScope,
  ledgerClaimId,
  type PayoutWorkflowInput,
} from '@allowance-vault/payout-workflow';
import type { Address } from '@solana/kit';

/** How old the last match of events and accounts may be. */
export const MAX_AGE_MS = 15 * 60_000;

export type RouteFacts =
  | { readonly kind: 'missing' }
  /** Not a route account of our program. */
  | { readonly kind: 'not_ours' }
  | {
      readonly kind: 'route';
      readonly allowance: Address;
      readonly partner: boolean;
      readonly attester: Address | null;
      readonly destination: Address;
      readonly active: boolean;
    };

export interface PartnerTerms {
  readonly attester: Address;
  readonly settlement: Address;
}

export interface LedgerFacts {
  /** `null` for a claim the ledger does not know. */
  readonly state: ClaimState | null;
  /** Why it failed, for a failed claim. */
  readonly failure: FailureReason | null;
  /** What of the claim is set aside. */
  readonly reserve: bigint;
  /** The claim's period scope: what was funded, and what of it is free. */
  readonly authorized: bigint;
  readonly unused: bigint;
}

/** `closed` is any run that is over, however it ended. */
export type WorkflowState = 'none' | 'running' | 'closed';

export interface StartFacts {
  readonly claim: ClaimHistory;
  readonly allowance: {
    readonly trusted: boolean;
    readonly ageMs: number | null;
    readonly rulesVersion: bigint;
  };
  /** The route account, read at finalized commitment, not older than the approval. */
  readonly route: RouteFacts;
  readonly terms: PartnerTerms;
  /** The payee details stored for the claim's biller hash. */
  readonly details: { readonly confirmedRate: string } | null;
  readonly periodCap: bigint | null;
  readonly ledger: LedgerFacts;
  readonly workflow: WorkflowState;
  readonly nowMs: number;
}

export type HeldReason =
  | 'finished'
  | 'in_progress'
  | 'wallet_route'
  | 'ended'
  | 'rules_changed'
  | 'past_expiry'
  | 'route_disabled'
  | 'foreign_attester'
  | 'not_approved'
  | 'closed_without_ending'
  | 'untrusted'
  | 'stale'
  | 'route_missing'
  | 'no_details'
  | 'no_room'
  | 'workflow_stopped'
  | 'reserve_refused'
  | 'cap_too_large'
  | 'released_without_us'
  | 'route_not_ours'
  | 'route_of_another_allowance'
  | 'foreign_destination'
  | 'events_disagree'
  | 'history_incomplete';

export interface Held {
  readonly kind: 'ignore' | 'wait' | 'needs_person';
  readonly reason: HeldReason;
}

export type StartDecision = Held | { readonly kind: 'start'; readonly input: PayoutWorkflowInput };

const ignore = (reason: HeldReason): Held => ({ kind: 'ignore', reason });
const wait = (reason: HeldReason): Held => ({ kind: 'wait', reason });
const needsPerson = (reason: HeldReason): Held => ({ kind: 'needs_person', reason });

/** The vault still holds the claim approved, and the ledger refused it for good. */
const isRefused = (claim: ClaimHistory, { state, failure }: LedgerFacts): boolean =>
  state === 'failed' &&
  failure === 'reserve_refused' &&
  claim.approved !== null &&
  claim.ending === null;

/**
 * Nothing is left to do. A `paid` claim is over for us too: only reconciliation moves it on. The
 * status alone is not enough, since it is final before the reserve is returned.
 */
export const isFinished = (claim: ClaimHistory, ledger: LedgerFacts): boolean =>
  ledger.state !== null &&
  (isFinal(ledger.state) || ledger.state === 'paid') &&
  ledger.reserve === 0n &&
  !isRefused(claim, ledger);

/** What was started already is asked of the ledger and the workflow. */
function started({ claim, ledger, workflow }: StartFacts): Held | null {
  if (isRefused(claim, ledger)) return needsPerson('reserve_refused');
  if (isFinished(claim, ledger)) return ignore('finished');
  if (workflow === 'running') return ignore('in_progress');
  const beyondRequested = ledger.state !== null && ledger.state !== 'requested';
  return beyondRequested || workflow === 'closed' ? needsPerson('workflow_stopped') : null;
}

/**
 * Whose route it is, before anything about the claim: a wallet claim and another partner's are
 * never ours, released or not.
 */
function routeOwner({ claim, route, terms }: StartFacts): Held | null {
  if (route.kind === 'missing') {
    return claim.releasedSlot === null ? wait('route_missing') : needsPerson('released_without_us');
  }
  if (route.kind === 'not_ours') return needsPerson('route_not_ours');
  if (!route.partner) return ignore('wallet_route');
  if (route.allowance !== claim.allowance) return needsPerson('route_of_another_allowance');
  return route.attester === terms.attester ? null : ignore('foreign_attester');
}

function onChain({ claim }: StartFacts): Held | null {
  // The USDC left without us.
  if (claim.releasedSlot !== null) return needsPerson('released_without_us');
  if (claim.ending !== null) return ignore('ended');
  const { approved } = claim;
  if (approved === null) return wait('not_approved');
  if (claim.closed) return wait('closed_without_ending');
  const same =
    approved.amount === claim.amount &&
    approved.billerHash.length === claim.billerHash.length &&
    approved.billerHash.every((byte, index) => byte === claim.billerHash[index]);
  return same ? null : needsPerson('events_disagree');
}

/** The program would refuse the capture, or the events may not be the truth. */
function usable({ claim, allowance, nowMs }: StartFacts): Held | null {
  if (allowance.rulesVersion !== claim.rulesVersion) return ignore('rules_changed');
  const expiresAt = claim.approved?.expiresAt ?? claim.requested.expiresAt;
  if (nowMs >= Number(expiresAt) * 1000) return ignore('past_expiry');
  if (!allowance.trusted) return wait('untrusted');
  return allowance.ageMs === null || allowance.ageMs >= MAX_AGE_MS ? wait('stale') : null;
}

function ourRoute({ route, terms }: StartFacts): Held | null {
  if (route.kind !== 'route') return wait('route_missing');
  if (!route.active) return ignore('route_disabled');
  return route.destination === terms.settlement ? null : needsPerson('foreign_destination');
}

/**
 * The reserve of an earlier claim that ended on chain is returned by its workflow a little later.
 * Started before that, this claim would be refused by the ledger, for good.
 */
function hasRoom({ claim, ledger }: StartFacts, cap: bigint): boolean {
  if (ledger.reserve > 0n) return true;
  const raised = cap > ledger.authorized ? cap - ledger.authorized : 0n;
  return ledger.unused + raised >= claim.amount;
}

function start(facts: StartFacts): StartDecision {
  const { claim, details, periodCap } = facts;
  if (periodCap === null) return needsPerson('history_incomplete');
  // The ledger could not hold it: the workflow would fail, and a claim is started once.
  if (periodCap > MAX_AMOUNT) return needsPerson('cap_too_large');
  if (details === null) return wait('no_details');
  if (!hasRoom(facts, periodCap)) return wait('no_room');
  return {
    kind: 'start',
    input: {
      claim: {
        claimId: ledgerClaimId(claim.address),
        scope: chainScope(claim.allowance, claim.periodIndex),
        currency: 'USDC',
        amount: claim.amount.toString(),
      },
      confirmedRatePaisePerUsdc: details.confirmedRate,
      chain: { claimAddress: claim.address, periodCap: periodCap.toString() },
    },
  };
}

export const startDecision = (facts: StartFacts): StartDecision =>
  started(facts) ??
  routeOwner(facts) ??
  onChain(facts) ??
  usable(facts) ??
  ourRoute(facts) ??
  start(facts);

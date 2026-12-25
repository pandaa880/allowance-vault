import { err, ok, type Result } from './result.js';

/**
 * Off-chain claim lifecycle for the partner route, slice 1 (ADR 0012, plans 03 and 04). It lives in
 * the ledger because the claim's status is written only through `transition`, inside the same
 * database transaction that reads the current status (`Ledger.applyClaimEvent`).
 *
 * Partner events arrive at least once and out of order, so a repeated or stale event is a no-op
 * (`changed: false`, post nothing), not an error. An event that contradicts the state is refused:
 * `partner_paid` after `failed` means money may have moved after the reserve was released, and
 * `partner_paid` from `requested` means money moved without a reserve. Both must stop the
 * workflow and alert, never be retried away.
 *
 * Reversals and FX holds (ADR 0012 addendum 2026-12-09, ADR 0014) add `fx_hold` (the partner holds
 * the payout while the FX rate is confirmed), `reversed` (money already released came back) and the
 * events `fx_hold`, `reconfirmed`, `fx_declined`, `fx_hold_expired`, `partner_reversed`. The full
 * status × event matrix is written out in the test as the spec.
 */
export const CLAIM_STATES = [
  'requested',
  'reserved',
  'fx_hold',
  'payout_unknown',
  'paid',
  'settled',
  'failed',
  'reversed',
] as const;
export type ClaimState = (typeof CLAIM_STATES)[number];

/**
 * `paid` records whether the partner's receipt was verified (a signed webhook). A poll answer is
 * not signed, so it gives an unverified `paid`; only a verified one may settle, so the product
 * never calls a payout confirmed on our own word.
 */
export type ClaimStatus =
  | { readonly state: Exclude<ClaimState, 'paid' | 'failed'> }
  | { readonly state: 'paid'; readonly receiptVerified: boolean }
  | { readonly state: 'failed'; readonly reason: FailureReason };

/**
 * Why a claim failed. `reserve_refused` means nothing was ever sent; `partner_failed` means a
 * reserved payout the partner failed; `fx_declined` and `fx_hold_expired` are the two ways an
 * `fx_hold` ends without a payout; `ended_on_chain` means the claim was rejected, cancelled or
 * expired on chain with nothing captured (ADR 0019). Each path absorbs only its own events.
 */
export const FAILURE_REASONS = [
  'reserve_refused',
  'partner_failed',
  'fx_declined',
  'fx_hold_expired',
  'ended_on_chain',
] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];

/** Every event type, as a value list (SQL CHECK and input validation use it). */
export const CLAIM_EVENT_TYPES = [
  'reserved',
  'reserve_refused',
  'submit_unknown',
  'partner_paid',
  'partner_failed',
  'reconciled',
  'fx_hold',
  'reconfirmed',
  'fx_declined',
  'fx_hold_expired',
  'partner_reversed',
  'ended_on_chain',
] as const;

export type ClaimEvent =
  /** The ledger posted the reserve. */
  | { readonly type: 'reserved' }
  /** The ledger refused the reserve (over the period cap). No money moved. */
  | { readonly type: 'reserve_refused' }
  /** The partner call timed out, returned 5xx or is still in progress: outcome unknown. */
  | { readonly type: 'submit_unknown' }
  /** The partner reports the payout paid; `receiptVerified` is true only for a signed webhook. */
  | { readonly type: 'partner_paid'; readonly receiptVerified: boolean }
  /** The partner reports the payout failed; the workflow releases the reserve. */
  | { readonly type: 'partner_failed' }
  /** A statement line confirms the payout. */
  | { readonly type: 'reconciled' }
  /** The partner accepted the payout but holds it while the FX rate is confirmed. */
  | { readonly type: 'fx_hold' }
  /** The family re-confirmed a rate; the claim returns to `reserved` to be quoted again. */
  | { readonly type: 'reconfirmed' }
  /** The FX rate was declined; the reserve is released and the claim ends failed. */
  | { readonly type: 'fx_declined' }
  /** The FX hold expired without a rate; the reserve is released and the claim ends failed. */
  | { readonly type: 'fx_hold_expired' }
  /** Money already released for the claim came back (bank return or partner recall). */
  | { readonly type: 'partner_reversed' }
  /** The claim is over on chain with nothing captured: no payout will follow. */
  | { readonly type: 'ended_on_chain' };
export type ClaimEventType = ClaimEvent['type'];

// Compile-time check that the value list and the union name the same event types.
type SameMembers<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const eventListMatchesUnion: SameMembers<(typeof CLAIM_EVENT_TYPES)[number], ClaimEventType> = true;
void eventListMatchesUnion;

export type TransitionRejection =
  | {
      readonly kind: 'IllegalTransition';
      readonly from: ClaimState;
      readonly event: ClaimEventType;
    }
  /** `reconciled` arrived while the `paid` receipt is still unverified. */
  | { readonly kind: 'ReceiptNotVerified' };

export interface TransitionOutcome {
  readonly status: ClaimStatus;
  /** False for a repeated or stale event: write nothing, post no ledger entry. */
  readonly changed: boolean;
}

const FINAL_STATES: ReadonlySet<ClaimState> = new Set(['settled', 'failed', 'reversed']);

/** Events that move a claim out of each state, and where they lead. */
const MOVES: Readonly<Record<ClaimState, Partial<Record<ClaimEventType, ClaimState>>>> = {
  requested: { reserved: 'reserved', reserve_refused: 'failed' },
  reserved: {
    submit_unknown: 'payout_unknown',
    partner_paid: 'paid',
    partner_failed: 'failed',
    fx_hold: 'fx_hold',
    ended_on_chain: 'failed',
  },
  fx_hold: {
    reconfirmed: 'reserved',
    fx_declined: 'failed',
    fx_hold_expired: 'failed',
    ended_on_chain: 'failed',
  },
  payout_unknown: { partner_paid: 'paid', partner_failed: 'failed', ended_on_chain: 'failed' },
  paid: { reconciled: 'settled', partner_reversed: 'reversed' },
  settled: {},
  failed: {},
  reversed: {},
};

/**
 * Events each status has already absorbed: a repeat or a late arrival changes nothing. Only events
 * on a path that could have led here count, so `failed` is split by its reason, and `paid` handles
 * `partner_paid` in `transitionFromPaid` (it may carry a verified upgrade, so it is not listed).
 */
const ALREADY_APPLIED: Readonly<Record<Exclude<ClaimState, 'failed'>, readonly ClaimEventType[]>> =
  {
    requested: [],
    reserved: ['reserved', 'reconfirmed'],
    fx_hold: ['reserved', 'fx_hold'],
    payout_unknown: ['reserved', 'submit_unknown', 'fx_hold', 'reconfirmed'],
    paid: ['reserved', 'submit_unknown', 'fx_hold', 'reconfirmed'],
    // `partner_reversed` is absorbed by `settled`: settled is final, and `reverseClaim` records the
    // reversal as a post-settlement adjustment (with refund and restore) instead of a new state.
    settled: [
      'reserved',
      'submit_unknown',
      'partner_paid',
      'reconciled',
      'fx_hold',
      'reconfirmed',
      'partner_reversed',
    ],
    reversed: [
      'reserved',
      'submit_unknown',
      'partner_paid',
      'fx_hold',
      'reconfirmed',
      'partner_reversed',
    ],
  };
const FAILED_ALREADY_APPLIED: Readonly<Record<FailureReason, readonly ClaimEventType[]>> = {
  reserve_refused: ['reserve_refused'],
  partner_failed: ['reserved', 'submit_unknown', 'partner_failed', 'fx_hold', 'reconfirmed'],
  fx_declined: ['reserved', 'fx_hold', 'reconfirmed', 'fx_declined'],
  fx_hold_expired: ['reserved', 'fx_hold', 'reconfirmed', 'fx_hold_expired'],
  ended_on_chain: ['reserved', 'submit_unknown', 'fx_hold', 'reconfirmed', 'ended_on_chain'],
};

const alreadyApplied = (status: ClaimStatus): readonly ClaimEventType[] =>
  status.state === 'failed' ? FAILED_ALREADY_APPLIED[status.reason] : ALREADY_APPLIED[status.state];

export const isFinal = (state: ClaimState): boolean => FINAL_STATES.has(state);

/** Applies one event to a claim. Pure: the caller persists the new status and posts entries. */
export function transition(
  status: ClaimStatus,
  event: ClaimEvent,
): Result<TransitionOutcome, TransitionRejection> {
  if (status.state === 'paid') {
    const paidResult = transitionFromPaid(status, event);
    if (paidResult) return paidResult;
  }
  const next = MOVES[status.state][event.type];
  if (next) return ok({ status: enter(next, event), changed: true });
  if (alreadyApplied(status).includes(event.type)) return ok({ status, changed: false });
  return err({ kind: 'IllegalTransition', from: status.state, event: event.type });
}

/** The `paid` rules the tables cannot express; `undefined` falls through to the tables. */
function transitionFromPaid(
  status: Extract<ClaimStatus, { state: 'paid' }>,
  event: ClaimEvent,
): Result<TransitionOutcome, TransitionRejection> | undefined {
  if (event.type === 'partner_paid') {
    if (event.receiptVerified && !status.receiptVerified) {
      return ok({ status: { state: 'paid', receiptVerified: true }, changed: true });
    }
    // Already verified, or an unsigned repeat: never downgrade, change nothing.
    return ok({ status, changed: false });
  }
  if (event.type === 'reconciled' && !status.receiptVerified) {
    return err({ kind: 'ReceiptNotVerified' });
  }
  return undefined;
}

function enter(state: ClaimState, event: ClaimEvent): ClaimStatus {
  if (state === 'paid') {
    return { state, receiptVerified: event.type === 'partner_paid' && event.receiptVerified };
  }
  if (state === 'failed') return { state, reason: failureReason(event) };
  return { state };
}

function failureReason(event: ClaimEvent): FailureReason {
  if (
    event.type === 'reserve_refused' ||
    event.type === 'partner_failed' ||
    event.type === 'fx_declined' ||
    event.type === 'fx_hold_expired' ||
    event.type === 'ended_on_chain'
  ) {
    return event.type;
  }
  // Unreachable while MOVES sends only these events to `failed`: a programming error.
  throw new Error(`event ${event.type} cannot fail a claim`);
}

import { err, ok, type Result } from './result.js';

/**
 * Off-chain claim lifecycle for the partner route, slice 1 (ADR 0012, plan 03).
 *
 * Partner events arrive at least once and out of order, so a repeated or stale event is a no-op
 * (`changed: false`, post nothing), not an error. An event that contradicts the state is refused:
 * `partner_paid` after `failed` means money may have moved after the reserve was released, and
 * `partner_paid` from `requested` means money moved without a reserve. Both must stop the
 * workflow and alert, never be retried away.
 */
export const CLAIM_STATES = [
  'requested',
  'reserved',
  'payout_unknown',
  'paid',
  'settled',
  'failed',
] as const;
export type ClaimState = (typeof CLAIM_STATES)[number];

/**
 * `paid` records whether the partner's receipt was verified (a signed webhook). A poll answer is
 * not signed, so it gives an unverified `paid`; only a verified one may settle, so the product
 * never calls a payout confirmed on our own word.
 */
export type ClaimStatus =
  | { readonly state: Exclude<ClaimState, 'paid'> }
  | { readonly state: 'paid'; readonly receiptVerified: boolean };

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
  | { readonly type: 'reconciled' };
export type ClaimEventType = ClaimEvent['type'];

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

const FINAL_STATES: ReadonlySet<ClaimState> = new Set(['settled', 'failed']);

/** Events that move a claim out of each state, and where they lead. */
const MOVES: Readonly<Record<ClaimState, Partial<Record<ClaimEventType, ClaimState>>>> = {
  requested: { reserved: 'reserved', reserve_refused: 'failed' },
  reserved: { submit_unknown: 'payout_unknown', partner_paid: 'paid', partner_failed: 'failed' },
  payout_unknown: { partner_paid: 'paid', partner_failed: 'failed' },
  paid: { reconciled: 'settled' },
  settled: {},
  failed: {},
};

/** Events each state has already absorbed: a repeat or a late arrival changes nothing. */
const ALREADY_APPLIED: Readonly<Record<ClaimState, readonly ClaimEventType[]>> = {
  requested: [],
  reserved: ['reserved'],
  payout_unknown: ['reserved', 'submit_unknown'],
  paid: ['reserved', 'submit_unknown', 'partner_paid'],
  settled: ['reserved', 'submit_unknown', 'partner_paid', 'reconciled'],
  failed: ['reserved', 'reserve_refused', 'submit_unknown', 'partner_failed'],
};

export const isFinal = (state: ClaimState): boolean => FINAL_STATES.has(state);

/** Applies one event to a claim. Pure: the caller persists the new status and posts entries. */
export function transition(
  status: ClaimStatus,
  event: ClaimEvent,
): Result<TransitionOutcome, TransitionRejection> {
  if (status.state === 'paid') {
    const paidResult = transitionFromPaid(status.receiptVerified, event);
    if (paidResult) return paidResult;
  }
  const next = MOVES[status.state][event.type];
  if (next) return ok({ status: enter(next, event), changed: true });
  if (ALREADY_APPLIED[status.state].includes(event.type)) return ok({ status, changed: false });
  return err({ kind: 'IllegalTransition', from: status.state, event: event.type });
}

/** The two `paid` rules the tables cannot express; `undefined` falls through to the tables. */
function transitionFromPaid(
  receiptVerified: boolean,
  event: ClaimEvent,
): Result<TransitionOutcome, TransitionRejection> | undefined {
  if (event.type === 'partner_paid' && event.receiptVerified && !receiptVerified) {
    return ok({ status: { state: 'paid', receiptVerified: true }, changed: true });
  }
  if (event.type === 'reconciled' && !receiptVerified) {
    return err({ kind: 'ReceiptNotVerified' });
  }
  return undefined;
}

function enter(state: ClaimState, event: ClaimEvent): ClaimStatus {
  if (state !== 'paid') return { state };
  return { state, receiptVerified: event.type === 'partner_paid' && event.receiptVerified };
}

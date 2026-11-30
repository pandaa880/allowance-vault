import type { ClaimEventType, ClaimState, ClaimStatus, FailureReason } from './claim-lifecycle.js';
import type { Currency } from './journal.js';

/** What a claim is for, fixed when it is opened. No personal data (OQ-17). */
export interface ClaimRecord {
  readonly claimId: string;
  /** The period scope the claim reserves against. */
  readonly scope: string;
  readonly currency: Currency;
  readonly amount: bigint;
}

/** A claim's current status and how many transitions led to it (0 = still `requested`). */
export interface ClaimView {
  readonly status: ClaimStatus;
  readonly seq: number;
}

/** One stored status change, as the `claim_transitions` columns hold it. */
export interface ClaimTransitionRow {
  readonly claimId: string;
  readonly seq: number;
  readonly fromState: ClaimState;
  readonly event: ClaimEventType;
  readonly toState: ClaimState;
  readonly receiptVerified: boolean | null;
  readonly failureReason: FailureReason | null;
}

export const INITIAL_CLAIM_VIEW: ClaimView = { status: { state: 'requested' }, seq: 0 };

/** The status a stored row ends in. Throws on a row the CHECK constraints should have refused. */
export function statusOf(row: ClaimTransitionRow): ClaimStatus {
  if (row.toState === 'paid') {
    if (row.receiptVerified === null) throw new Error(`claim ${row.claimId}: paid without flag`);
    return { state: 'paid', receiptVerified: row.receiptVerified };
  }
  if (row.toState === 'failed') {
    if (row.failureReason === null) throw new Error(`claim ${row.claimId}: failed without reason`);
    return { state: 'failed', reason: row.failureReason };
  }
  return { state: row.toState };
}

/** The row that records `from → to` as transition number `seq`. */
export function transitionRow(
  claimId: string,
  seq: number,
  from: ClaimStatus,
  event: ClaimEventType,
  to: ClaimStatus,
): ClaimTransitionRow {
  return {
    claimId,
    seq,
    fromState: from.state,
    event,
    toState: to.state,
    receiptVerified: to.state === 'paid' ? to.receiptVerified : null,
    failureReason: to.state === 'failed' ? to.reason : null,
  };
}

/** True when two records describe the same claim (a replayed open). */
export const sameClaim = (a: ClaimRecord, b: ClaimRecord): boolean =>
  a.claimId === b.claimId &&
  a.scope === b.scope &&
  a.currency === b.currency &&
  a.amount === b.amount;

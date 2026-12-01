// Pure payout rules shared by the workflow and its activities. This file runs inside the Temporal
// workflow sandbox too, so it imports types only: no Node APIs, no I/O, no clock.
import type { Currency } from '@allowance-vault/ledger';

/**
 * The claim a payout is for, as the workflow carries it. The amount is integer base units as a
 * decimal string, because Temporal stores workflow input as JSON and a bigint does not survive it.
 */
export interface PayoutClaim {
  readonly claimId: string;
  readonly scope: string;
  readonly currency: Currency;
  readonly amount: string;
}

/**
 * What the partner told us, reduced to what the workflow acts on.
 * - `unknown`: no answer (timeout, dropped connection, 5xx, request in flight). Money may have
 *   moved, so the reserve stays and we ask again; we never pay again on an unknown (ADR 0011).
 * - `not_found`: the partner has no payout for the reference. Counts as pending until the
 *   not-found window has passed, because a weak partner's enquiry lags its own writes.
 * - `needs_attention`: an answer that no retry can fix (a request we built wrong, a reused key with
 *   another body, a payout for another amount). The workflow stops with the funds still reserved.
 */
export type PartnerAnswer =
  | { readonly kind: 'paid'; readonly payoutId: string }
  | { readonly kind: 'failed'; readonly payoutId: string }
  | { readonly kind: 'pending' }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'unknown'; readonly reason: string }
  | { readonly kind: 'needs_attention'; readonly reason: string };

export type NextStep = 'settle' | 'release' | 'wait' | 'resubmit' | 'stop';

/**
 * What to do after an answer. Only a definite `paid` or `failed` moves money in the ledger. A pay
 * call is repeated only after `not_found` has outlasted the window, and then with the same
 * reference and key, so a partner that kept its record still answers with the first payout.
 */
export function nextStep(answer: PartnerAnswer, msSinceSubmit: number, windowMs: number): NextStep {
  if (answer.kind === 'not_found') return msSinceSubmit >= windowMs ? 'resubmit' : 'wait';
  return STEP_FOR[answer.kind];
}

const STEP_FOR: Readonly<Record<Exclude<PartnerAnswer['kind'], 'not_found'>, NextStep>> = {
  paid: 'settle',
  failed: 'release',
  pending: 'wait',
  unknown: 'wait',
  needs_attention: 'stop',
};

/** Timing knobs: ADR 0011 defaults; tests shorten them to seconds. */
export interface PayoutTiming {
  /** How long a `not_found` counts as pending after a pay call. */
  readonly notFoundWindowMs: number;
  /** Wait between enquiries while the outcome is unknown. */
  readonly pollIntervalMs: number;
  /** Log a stuck-claim warning once the claim has been `payout_unknown` this long (OQ-13). */
  readonly stuckAfterMs: number;
  /** Start-to-close timeout of one pay call; a lost activity counts as an unknown outcome. */
  readonly submitTimeoutMs: number;
}

export const DEFAULT_TIMING: PayoutTiming = {
  notFoundWindowMs: 15 * 60_000,
  pollIntervalMs: 10_000,
  stuckAfterMs: 30 * 60_000,
  submitTimeoutMs: 30_000,
};

/** True once a claim has waited on an unknown outcome for at least the stuck limit. */
export const isStuck = (unknownSinceMs: number, nowMs: number, stuckAfterMs: number): boolean =>
  nowMs - unknownSinceMs >= stuckAfterMs;

/** Idempotency keys: one per claim for the pay call and the reserve, one per payout for settle. */
export const payoutKeys = {
  /** Sent to the partner on every pay call for the claim, retries included. */
  partner: (claimId: string): string => `payout:${claimId}`,
  reserve: (claimId: string): string => `reserve:${claimId}`,
  /** Per partner payout: a second payout's settle hits the L1 guard instead of replaying. */
  settle: (claimId: string, payoutId: string): string => `settle:${claimId}:${payoutId}`,
  release: (claimId: string): string => `release:${claimId}`,
};

/** How a payout workflow ended. A stop for attention ends the workflow as failed instead. */
export type PayoutResult =
  | { readonly outcome: 'paid'; readonly payoutId: string; readonly payCalls: number }
  | { readonly outcome: 'failed'; readonly payoutId: string; readonly payCalls: number }
  | { readonly outcome: 'reserve_refused' };

/** What the `status` query returns while the workflow runs. */
export interface PayoutView {
  readonly phase:
    | 'opening'
    | 'reserving'
    | 'paying'
    | 'payout_unknown'
    | 'settling'
    | 'releasing'
    | 'done';
  readonly payCalls: number;
  readonly payoutId: string | null;
  /** Workflow time when the outcome became unknown; null while it is known. */
  readonly unknownSinceMs: number | null;
  readonly stuck: boolean;
}

/** Error types the workflow and activities raise as non-retryable: each one needs a human. */
export const NEEDS_ATTENTION = {
  claim: 'ClaimRejected',
  transition: 'IllegalClaimTransition',
  posting: 'PostingRefused',
  partner: 'PartnerNeedsAttention',
  input: 'InvalidPayoutInput',
} as const;

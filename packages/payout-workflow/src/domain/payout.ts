// Pure payout rules shared by the workflow and its activities. This file runs inside the Temporal
// workflow sandbox too, so it imports types only: no Node APIs, no I/O, no clock.
import type { ClaimStatus, Currency } from '@allowance-vault/ledger';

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

/** How a claim on chain can be over: the only things that return its reserve (ADR 0018). */
export const CHAIN_ENDINGS = ['rejected', 'cancelled', 'expired', 'refunded'] as const;
export type ChainEnding = (typeof CHAIN_ENDINGS)[number];

export const isChainEnding = (value: unknown): value is ChainEnding =>
  CHAIN_ENDINGS.some((ending) => ending === value);

/** Ended with nothing captured, so no INR was or will be paid. A refund follows a capture. */
export const endedUncaptured = (ending: ChainEnding | null): boolean =>
  ending !== null && ending !== 'refunded';

/** A base58 address. A claim id has hyphens, so no reference is both. */
export const CLAIM_ADDRESS_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/**
 * What the partner told us, reduced to what the workflow acts on.
 * - `pending`: the partner holds a payout for us but has not finished it. Its id is kept when the
 *   partner gave one: from then on we know a payout exists and never pay again.
 * - `unknown`: no answer (timeout, dropped connection, 5xx, request in flight). Money may have
 *   moved, so the reserve stays and we ask again; we never pay again on an unknown (ADR 0011).
 * - `quote_expired`: the pay call was refused before any debit because the quote had expired
 *   (ADR 0014). A definite answer about that call only: quote again, same key.
 * - `not_found`: the partner has no payout for the reference. Counts as pending until the
 *   not-found window has passed, because a weak partner's enquiry lags its own writes.
 * - `needs_attention`: an answer that no retry can fix (a request we built wrong, a reused key with
 *   another body, a payout for another claim or amount). The workflow stops, funds stay reserved.
 */
export type PartnerAnswer =
  | { readonly kind: 'paid'; readonly payoutId: string }
  | { readonly kind: 'failed'; readonly payoutId: string }
  | { readonly kind: 'pending'; readonly payoutId: string | null }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'quote_expired' }
  | { readonly kind: 'unknown'; readonly reason: string }
  | { readonly kind: 'needs_attention'; readonly reason: string };

export type NextStep = 'settle' | 'release' | 'wait' | 'resubmit' | 'requote' | 'stop';

/** What the workflow knows when it decides, besides the latest answer. */
export interface PayContext {
  readonly msSinceSubmit: number;
  readonly notFoundWindowMs: number;
  /** True once any answer named a payout: a later `not_found` is lag, never a reason to pay. */
  readonly payoutSeen: boolean;
  readonly payCalls: number;
  readonly maxPayCalls: number;
}

/**
 * What to do after an answer. Only a definite `paid` or `failed` moves money in the ledger. A pay
 * call is repeated only after `not_found` has outlasted the window, no payout was ever named, and
 * the pay-call budget is not spent; then with the same reference and key, so a partner that kept
 * its record still answers with the first payout. A `quote_expired` pay call moved nothing, so it is
 * repeated with a new quote at once, within the same budget. A spent budget stops for a human.
 */
export function nextStep(answer: PartnerAnswer, ctx: PayContext): NextStep {
  if (answer.kind === 'quote_expired') return ctx.payCalls < ctx.maxPayCalls ? 'requote' : 'stop';
  if (answer.kind !== 'not_found') return STEP_FOR[answer.kind];
  if (ctx.payoutSeen || ctx.msSinceSubmit < ctx.notFoundWindowMs) return 'wait';
  return ctx.payCalls < ctx.maxPayCalls ? 'resubmit' : 'stop';
}

type MappedKind = Exclude<PartnerAnswer['kind'], 'not_found' | 'quote_expired'>;

const STEP_FOR: Readonly<Record<MappedKind, NextStep>> = {
  paid: 'settle',
  failed: 'release',
  pending: 'wait',
  unknown: 'wait',
  needs_attention: 'stop',
};

/** The payout id an answer names, if any. */
export function payoutIdOf(answer: PartnerAnswer): string | null {
  if (answer.kind === 'paid' || answer.kind === 'failed' || answer.kind === 'pending') {
    return answer.payoutId;
  }
  return null;
}

/**
 * A claim already paid, settled, failed or reversed was handled by an earlier run (for example one
 * whose workflow history has since been deleted, so its id no longer blocks a new start): never pay
 * again. `reversed` is terminal too: the payout happened and was later refunded by the
 * `ReversalWorkflow`, so a new payout run must not reserve or pay it again (R11).
 */
export const alreadyHandled = (status: ClaimStatus): boolean =>
  status.state === 'paid' ||
  status.state === 'settled' ||
  status.state === 'failed' ||
  status.state === 'reversed';

/** What the ledger said about this run's reserve posting. */
export type ReserveOutcome = 'created' | 'replayed' | 'refused';

/**
 * The first move once the claim is reserved. Only a run that reserved a `requested` claim itself
 * pays straight away. A replayed reserve, or a claim already `reserved` or `payout_unknown`, means
 * an earlier run or attempt may already have paid: ask the partner before paying.
 */
export const firstMove = (
  before: ClaimStatus,
  reserve: 'created' | 'replayed',
): 'pay' | 'enquire' => (before.state === 'requested' && reserve === 'created' ? 'pay' : 'enquire');

/** Timing knobs: ADR 0011 defaults; tests shorten them to seconds. */
export interface PayoutTiming {
  /** How long a `not_found` counts as pending after a pay call. */
  readonly notFoundWindowMs: number;
  /** First wait between enquiries while the outcome is unknown; doubles up to the maximum. */
  readonly pollIntervalMs: number;
  readonly maxPollIntervalMs: number;
  /** Log a stuck-claim warning once the claim has been `payout_unknown` this long (OQ-13). */
  readonly stuckAfterMs: number;
  /** Start-to-close timeout of one pay call; a lost activity counts as an unknown outcome. */
  readonly submitTimeoutMs: number;
  /** Pay calls per claim, the first included; past it a `not_found` needs a human. */
  readonly maxPayCalls: number;
  /** Longest wait between attempts of a reversal whose payout is not booked yet. */
  readonly reversalRetryCapMs: number;
  /** Chain mode: a claim that has not ended this long after its payout failed is warned about. */
  readonly endingLateMs: number;
}

export const DEFAULT_TIMING: PayoutTiming = {
  notFoundWindowMs: 15 * 60_000,
  pollIntervalMs: 10_000,
  maxPollIntervalMs: 5 * 60_000,
  stuckAfterMs: 30 * 60_000,
  submitTimeoutMs: 30_000,
  maxPayCalls: 3,
  reversalRetryCapMs: 60 * 60_000,
  // A claim expires within 24 hours of its approval; this leaves an hour to say so on chain.
  endingLateMs: 25 * 60 * 60_000,
};

/** Fills defaults; returns a reason when a value is not a positive finite number. */
const TIMING_KEYS = [
  'notFoundWindowMs',
  'pollIntervalMs',
  'maxPollIntervalMs',
  'stuckAfterMs',
  'submitTimeoutMs',
  'maxPayCalls',
  'reversalRetryCapMs',
  'endingLateMs',
] as const satisfies readonly (keyof PayoutTiming)[];

export function resolveTiming(
  input: Partial<PayoutTiming> | undefined,
):
  | { readonly ok: true; readonly timing: PayoutTiming }
  | { readonly ok: false; readonly reason: string } {
  const timing = { ...DEFAULT_TIMING };
  for (const key of TIMING_KEYS) {
    const value: unknown = input?.[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      return { ok: false, reason: `timing.${key} must be a positive number` };
    }
    timing[key] = value;
  }
  if (!Number.isInteger(timing.maxPayCalls)) {
    return { ok: false, reason: 'timing.maxPayCalls must be an integer' };
  }
  return { ok: true, timing };
}

/** Wait before enquiry number `polls` (0-based): doubles from the first interval, capped. */
export const pollDelayMs = (timing: PayoutTiming, polls: number): number =>
  Math.min(timing.pollIntervalMs * 2 ** Math.min(polls, 30), timing.maxPollIntervalMs);

/** Wait after reversal attempt number `attempt` (0-based): same doubling, its own higher cap. */
export const reversalDelayMs = (timing: PayoutTiming, attempt: number): number =>
  pollDelayMs({ ...timing, maxPollIntervalMs: timing.reversalRetryCapMs }, attempt);

/**
 * The wait before asking again how a claim ended. Once an ending is late it is asked for as rarely
 * as a reversal, so that a refund that never comes does not fill the workflow's history.
 */
export function endingDelayMs(timing: PayoutTiming, polls: number, waitedMs: number): number {
  const often = pollDelayMs(timing, polls);
  return waitedMs < timing.endingLateMs ? often : Math.max(often, reversalDelayMs(timing, polls));
}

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
  | { readonly outcome: 'reserve_refused' }
  /** The claim was rejected, cancelled or expired on chain: nothing captured, reserve returned. */
  | { readonly outcome: 'ended_on_chain'; readonly payCalls: number }
  /** The family declined, or the hold ran out: the reserve went back, nothing was paid. */
  | { readonly outcome: 'fx_declined' | 'fx_hold_expired'; readonly payCalls: number };

/** What the `status` query returns while the workflow runs. */
export interface PayoutView {
  readonly phase:
    | 'opening'
    | 'reserving'
    | 'fx_hold'
    | 'paying'
    | 'payout_unknown'
    | 'settling'
    /** Chain mode: no payout will follow; the reserve waits for the chain to show an ending. */
    | 'awaiting_chain'
    | 'releasing'
    | 'done';
  readonly payCalls: number;
  /** The payout the partner named, once it named one. */
  readonly payoutId: string | null;
  /** Workflow time when the outcome became unknown; null while it is known. */
  readonly unknownSinceMs: number | null;
  readonly stuck: boolean;
  /** While `fx_hold`: the rate to show the family (`reconfirm` must carry it); else null. */
  readonly shownRatePaisePerUsdc: string | null;
  /** When the hold ends, counted from the claim's first hold; null before any hold. */
  readonly holdEndsAtMs: number | null;
}

/** Error types the workflow and activities raise as non-retryable: each one needs a human. */
export const NEEDS_ATTENTION = {
  claim: 'ClaimRejected',
  transition: 'IllegalClaimTransition',
  posting: 'PostingRefused',
  partner: 'PartnerNeedsAttention',
  input: 'InvalidPayoutInput',
  reversal: 'ReversalNeedsAttention',
} as const;

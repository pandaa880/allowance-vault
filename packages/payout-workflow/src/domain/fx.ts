// Pure FX consent rules (ADR 0014, invariant L5). Runs inside the Temporal workflow sandbox too:
// types only, no clock, no I/O. Rates are paise per 1 USDC; all arithmetic is on integers.
import type { Quote } from '@allowance-vault/mock-partner';
import type { PayoutClaim } from './payout.js';

/** The versioned quote policy of a route. Worker configuration, never a workflow input. */
export interface QuotePolicy {
  readonly policyId: string;
  readonly policyVersion: number;
  /** How much worse than the confirmed rate a new rate may be, in basis points. */
  readonly bandBps: number;
  readonly holdTtlMs: number;
}

export const DEFAULT_QUOTE_POLICY: QuotePolicy = {
  policyId: 'partner-inr',
  policyVersion: 1,
  bandBps: 100,
  holdTtlMs: 24 * 60 * 60_000,
};

const MAX_INT4 = 2_147_483_647;

const isIntegerIn = (value: number, min: number, max: number): boolean =>
  Number.isSafeInteger(value) && value >= min && value <= max;

/** Why the ledger could not snapshot this policy, or null when it can. */
export function quotePolicyProblem(policy: QuotePolicy): string | null {
  if (!policy.policyId) return 'policyId is missing';
  if (!isIntegerIn(policy.policyVersion, 1, MAX_INT4)) return 'policyVersion must be 1 or more';
  if (!isIntegerIn(policy.bandBps, 0, 10_000)) return 'bandBps must be an integer from 0 to 10000';
  if (!isIntegerIn(policy.holdTtlMs, 1, Number.MAX_SAFE_INTEGER)) {
    return 'holdTtlMs must be a positive integer';
  }
  return null;
}

/** A partner quote as the workflow carries it: integers as strings, so it survives JSON. */
export interface QuoteRef {
  readonly quoteId: string;
  readonly ratePaisePerUsdc: string;
  readonly targetPaise: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

const POSITIVE_INTEGER = /^[1-9]\d{0,18}$/;
/** The largest value of a Postgres bigint, which the ledger stores rates and targets in. */
const MAX_RATE = 9_223_372_036_854_775_807n;
const BPS_DENOMINATOR = 10_000n;
const USDC_BASE_UNITS = 1_000_000n;

export const isRateString = (value: unknown): value is string =>
  typeof value === 'string' && POSITIVE_INTEGER.test(value) && BigInt(value) <= MAX_RATE;

/** One-sided: `rate` may be at most `bandBps` worse (fewer paise) than the confirmed `anchor`. */
export const withinBand = (rate: string, anchor: string, bandBps: number): boolean =>
  BigInt(rate) * BPS_DENOMINATOR >= BigInt(anchor) * (BPS_DENOMINATOR - BigInt(bandBps));

export const isExpired = (expiresAt: number, nowMs: number): boolean => nowMs >= expiresAt;

const isUnixMs = (value: number): boolean => Number.isSafeInteger(value) && value > 0;

/** Why a quote may not be bound to this claim, or null when it may. */
export function quoteMismatch(quote: Quote, claim: PayoutClaim): string | null {
  if (quote.id === '') return 'quote has no id';
  if (quote.sourceAmount !== claim.amount || quote.sourceCurrency !== claim.currency) {
    return `quote ${quote.id} is for ${quote.sourceAmount} ${quote.sourceCurrency}, claim is ${claim.amount} ${claim.currency}`;
  }
  if (!isRateString(quote.ratePaisePerUsdc)) {
    return `quote ${quote.id} has rate ${String(quote.ratePaisePerUsdc)}, not a positive integer string`;
  }
  const expected = (BigInt(claim.amount) * BigInt(quote.ratePaisePerUsdc)) / USDC_BASE_UNITS;
  if (expected < 1n) return `quote ${quote.id} would deliver 0 paise`;
  if (expected > MAX_RATE) {
    return `quote ${quote.id} targets ${expected} INR, more than the ledger can hold`;
  }
  // Compared as strings, so only the canonical form of the expected amount passes.
  if (quote.targetCurrency !== 'INR' || quote.targetAmount !== String(expected)) {
    return `quote ${quote.id} targets ${quote.targetAmount} ${quote.targetCurrency}, its rate gives ${expected} INR`;
  }
  if (!isUnixMs(quote.createdAt) || !isUnixMs(quote.expiresAt)) {
    return `quote ${quote.id} has no finite creation and expiry times`;
  }
  if (quote.expiresAt <= quote.createdAt) {
    return `quote ${quote.id} expires before it was created`;
  }
  return null;
}

/** True when a payout spent exactly the quote bound to the claim. */
export const matchesBoundQuote = (
  payout: {
    readonly quoteId?: string | undefined;
    readonly targetAmount?: string | undefined;
    readonly targetCurrency?: string | undefined;
  },
  bound: Pick<QuoteRef, 'quoteId' | 'targetPaise'>,
): boolean =>
  payout.quoteId === bound.quoteId &&
  payout.targetAmount === bound.targetPaise &&
  payout.targetCurrency === 'INR';

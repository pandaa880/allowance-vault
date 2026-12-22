/** FX data the ledger keeps per claim (ADR 0014). Rates are paise per 1 USDC. */

/** The quote policy snapshot a claim runs under, fixed when its first rate is confirmed. */
export interface FxTerms {
  readonly policyId: string;
  readonly policyVersion: number;
  /** How much worse than the confirmed rate a new rate may be, in basis points. */
  readonly bandBps: number;
  readonly holdTtlMs: number;
}

/** A rate the family confirmed. The highest `seq` is the band anchor. */
export interface ConfirmedRate {
  readonly seq: number;
  readonly ratePaisePerUsdc: bigint;
}

/** A stored rate with the key that recorded it; null for the first one (it came with the terms). */
export interface ConfirmedRateRow extends ConfirmedRate {
  readonly idempotencyKey: string | null;
}

/** A partner quote bound to a claim. Times are unix milliseconds. */
export interface BoundQuote {
  readonly quoteId: string;
  readonly ratePaisePerUsdc: bigint;
  readonly targetPaise: bigint;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface ClaimFx {
  /** Null until the terms are recorded; then there is at least one confirmed rate. */
  readonly terms: FxTerms | null;
  /** By `seq`, so the anchor is last. */
  readonly confirmedRates: readonly ConfirmedRate[];
  /** In the order they were bound. */
  readonly quotes: readonly BoundQuote[];
}

export const sameTerms = (a: FxTerms, b: FxTerms): boolean =>
  a.policyId === b.policyId &&
  a.policyVersion === b.policyVersion &&
  a.bandBps === b.bandBps &&
  a.holdTtlMs === b.holdTtlMs;

export const sameQuote = (a: BoundQuote, b: BoundQuote): boolean =>
  a.quoteId === b.quoteId &&
  a.ratePaisePerUsdc === b.ratePaisePerUsdc &&
  a.targetPaise === b.targetPaise &&
  a.createdAt === b.createdAt &&
  a.expiresAt === b.expiresAt;

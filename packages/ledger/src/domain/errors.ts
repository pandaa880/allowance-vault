import type { ClaimState } from './claim-lifecycle.js';
import type { Currency } from './journal.js';

/**
 * Two kinds of failure, handled differently:
 * - A refusal (`PostRejection`): the request is well formed, but the ledger's current state
 *   forbids it. Nothing was written. Use cases return it as a value, so the caller has to decide
 *   (compensate, ask the family, alert) instead of retrying blindly.
 * - Everything else is thrown: a malformed request (`InvalidRequest`, `InvalidAmount`,
 *   `UnbalancedTransaction`) is a caller bug, and an infrastructure failure (`LockTimeout`, pg
 *   errors) is worth retrying. The classes below for refusals are only the signal that rolls the
 *   database transaction back; they never leave the use case.
 */
export type PostRejection =
  | { readonly kind: 'IdempotencyConflict'; readonly idempotencyKey: string }
  | { readonly kind: 'OverCommitted'; readonly scope: string; readonly unusedAfter: bigint }
  | { readonly kind: 'CurrencyMismatch'; readonly currency: Currency }
  /** L1: the posting would take more out of the claim's `reserved` than was put in. */
  | { readonly kind: 'ClaimNotReserved'; readonly claimId: string; readonly reservedAfter: bigint }
  /** L1: the posting would reserve more for the claim than the claim's amount. */
  | {
      readonly kind: 'ClaimOverReserved';
      readonly claimId: string;
      readonly reservedAfter: bigint;
    }
  /** The posting names another scope, currency or amount than the opened claim. */
  | { readonly kind: 'ClaimMismatch'; readonly claimId: string }
  /** The posting moves `reserved` for a claim that was never opened. */
  | { readonly kind: 'UnknownClaim'; readonly claimId: string }
  /** L1: the posting would credit more `released` for the claim than was ever released. */
  | { readonly kind: 'ClaimNotReleased'; readonly claimId: string; readonly releasedAfter: bigint }
  /** The posting would credit `restored` more than the scope's cumulative `refunded`. */
  | {
      readonly kind: 'OverRestored';
      readonly scope: string;
      readonly restored: bigint;
      readonly refunded: bigint;
    }
  /** `recordFxAdjustment` needs a `paid` or `settled` claim whose payout was not returned. */
  | { readonly kind: 'ClaimNotPaid'; readonly claimId: string }
  /** All FX differences on one claim together may not exceed the claim's amount. */
  | {
      readonly kind: 'FxAdjustmentExceedsClaim';
      readonly claimId: string;
      readonly totalAfter: bigint;
    };

/** Refusals of the claim records themselves (not of a posting). */
export type ClaimRejection =
  | { readonly kind: 'UnknownClaim'; readonly claimId: string }
  /** The claim id was opened before with a different scope, currency or amount. */
  | { readonly kind: 'ClaimConflict'; readonly claimId: string };

/** Refusals of a claim's FX records (ADR 0014). Nothing was written. */
export type FxRejection =
  | { readonly kind: 'UnknownClaim'; readonly claimId: string }
  /** The same identity (the claim's terms, a re-confirm key, a quote id) holds another value. */
  | {
      readonly kind: 'FxConflict';
      readonly claimId: string;
      readonly record: 'terms' | 'confirmed_rate' | 'quote';
    }
  /** A re-confirm outside `fx_hold`, or a quote outside `reserved` and `payout_unknown`. */
  | { readonly kind: 'FxStateRefused'; readonly claimId: string; readonly state: ClaimState }
  | { readonly kind: 'FxTermsMissing'; readonly claimId: string };

export class UnbalancedTransaction extends Error {
  override readonly name = 'UnbalancedTransaction';
}

export class IdempotencyConflict extends Error {
  override readonly name = 'IdempotencyConflict';
  constructor(readonly idempotencyKey: string) {
    super(`idempotency key ${idempotencyKey} was already used with a different request`);
  }
}

/** The posting would leave `unused` below zero in `scope`, so it was rolled back. */
export class OverCommitted extends Error {
  override readonly name = 'OverCommitted';
  constructor(
    readonly scope: string,
    /** What `unused` would have been (negative). */
    readonly unusedAfter: bigint,
  ) {
    super(`scope ${scope}: posting would over-commit by ${-unusedAfter}`);
  }
}

/** Rollback signal for `ClaimMismatch` (posting differs from the claim) or `UnknownClaim`. */
export class ClaimMismatch extends Error {
  override readonly name = 'ClaimMismatch';
  constructor(
    readonly claimId: string,
    readonly kind: 'ClaimMismatch' | 'UnknownClaim' = 'ClaimMismatch',
  ) {
    super(
      kind === 'UnknownClaim'
        ? `claim ${claimId}: posting moves reserved for a claim that was never opened`
        : `claim ${claimId}: posting does not match the claim's scope, currency or amount`,
    );
  }
}

/**
 * Rollback signal for the two L1 refusals: the claim's `reserved` balance would leave the range
 * 0..amount (`ClaimNotReserved` below, `ClaimOverReserved` above).
 */
export class ClaimReserveViolation extends Error {
  override readonly name = 'ClaimReserveViolation';
  constructor(
    readonly kind: 'ClaimNotReserved' | 'ClaimOverReserved',
    readonly claimId: string,
    /** The claim's `reserved` balance the posting would have left. */
    readonly reservedAfter: bigint,
  ) {
    super(`claim ${claimId}: ${kind}, reserved would be ${reservedAfter}`);
  }
}

/** An amount is not a positive integer that fits a Postgres bigint. */
export class InvalidAmount extends Error {
  override readonly name = 'InvalidAmount';
}

/**
 * Rollback signal for the L1 guard on `released`: a reversal refunds money that was never
 * released (`ClaimNotReleased`). `releasedAfter` is the net that went negative.
 */
export class ClaimReleaseViolation extends Error {
  override readonly name = 'ClaimReleaseViolation';
  constructor(
    readonly claimId: string,
    /** The claim's `released` balance (debits minus credits) the posting would have left. */
    readonly releasedAfter: bigint,
  ) {
    super(`claim ${claimId}: released would be ${releasedAfter}`);
  }
}

/** The posting would credit `restored` more than the scope's cumulative `refunded`. */
export class OverRestored extends Error {
  override readonly name = 'OverRestored';
  constructor(
    readonly scope: string,
    readonly restored: bigint,
    readonly refunded: bigint,
  ) {
    super(`scope ${scope}: restored ${restored} exceeds refunded ${refunded}`);
  }
}

export class CurrencyMismatch extends Error {
  override readonly name = 'CurrencyMismatch';
  constructor(
    /** The currency of the refused transaction. */
    readonly currency: Currency,
    message: string,
  ) {
    super(message);
  }
}

/** A request field fails its format rule (empty scope, oversized key, malformed claim id, ...). */
export class InvalidRequest extends Error {
  override readonly name = 'InvalidRequest';
}

/** Another writer held a lock past the timeout. Safe to retry: nothing was written. */
export class LockTimeout extends Error {
  override readonly name = 'LockTimeout';
}

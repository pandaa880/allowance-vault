import type { EnquireError, SubmitError } from '../domain/errors.js';
import type {
  PartnerCapabilities,
  Payout,
  SubmitPayoutIntent,
  SubmitPayoutResult,
} from '../domain/payout.js';
import type { Quote } from '../domain/quote.js';
import type { Result } from '../domain/result.js';

export type PartnerHttpStatus = 200 | 201 | 400 | 404 | 409 | 422 | 500;

export type IdempotencyRecord =
  | {
      readonly state: 'in_progress';
      readonly key: string;
      readonly canonicalRequest: string;
      readonly createdAt: number;
      readonly expiresAt: number;
    }
  | {
      readonly state: 'completed';
      readonly key: string;
      readonly canonicalRequest: string;
      readonly createdAt: number;
      readonly expiresAt: number;
      readonly responseStatus: PartnerHttpStatus;
      readonly responseBody: unknown;
    };

export interface InProgressIdempotencyRecord {
  readonly key: string;
  readonly canonicalRequest: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export type IdempotencyClaimResult =
  | { readonly outcome: 'claimed' }
  | { readonly outcome: 'exists'; readonly record: IdempotencyRecord };

/** Storage port behind the mock partner HTTP server. */
export interface PayoutStore {
  claimIdempotencyKey(
    record: InProgressIdempotencyRecord,
    nowMs: number,
  ): Promise<IdempotencyClaimResult>;
  completeIdempotencyKey(
    key: string,
    startedAt: number,
    responseStatus: PartnerHttpStatus,
    responseBody: unknown,
  ): Promise<void>;
  forgetIdempotencyKey(key: string): Promise<void>;

  savePayout(payout: Payout, options?: { readonly registerDedupe?: boolean }): Promise<void>;
  findPayoutById(id: string): Promise<Payout | undefined>;
  findLatestPayoutByReference(reference: string): Promise<Payout | undefined>;
  findDedupedPayoutByReference(reference: string): Promise<Payout | undefined>;
  listPayoutsByReference(reference: string): Promise<readonly Payout[]>;
  forgetReferenceDedupe(reference: string): Promise<void>;
  /** Overwrites a saved payout (same id) in every index, without adding a second one. */
  replacePayout(payout: Payout): Promise<void>;
  listPayouts(): Promise<readonly Payout[]>;

  saveQuote(quote: Quote): Promise<void>;
  findQuote(id: string): Promise<Quote | undefined>;
  /**
   * Ties a quote to the payout reference that uses it. Atomic: the first reference wins, the same
   * reference may bind again, any other reference is refused.
   */
  bindQuote(id: string, reference: string): Promise<boolean>;
}

/** Outbound payout event port. `publish` returns at once; delivery happens in the background. */
export interface PayoutEventSink {
  publish(payout: Payout): void;
}

/** Partner-neutral port consumed by payout workflows (events added in a later PR). */
export interface PartnerPort {
  readonly capabilities: PartnerCapabilities;
  submit(intent: SubmitPayoutIntent): Promise<Result<SubmitPayoutResult, SubmitError>>;
  enquire(reference: string): Promise<Result<Payout, EnquireError>>;
}

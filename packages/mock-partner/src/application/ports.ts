import type { Address, Instruction } from '@solana/kit';
import type { AcceptedClaim } from '../domain/claim-check.js';
import type { EnquireError, QuoteError, SubmitError } from '../domain/errors.js';
import type {
  PartnerCapabilities,
  Payout,
  PayoutStatus,
  ReversalReason,
  SubmitPayoutIntent,
  SubmitPayoutResult,
} from '../domain/payout.js';
import type { Quote } from '../domain/quote.js';
import type { Result } from '../domain/result.js';
import type { RawAccount } from '../domain/vault-accounts.js';
import type { CreateQuoteRequest } from './schemas.js';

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

export interface SavePayoutOptions {
  readonly registerDedupe?: boolean;
  /** The quote this payout spends; `nowMs` is the instant the payout starts. */
  readonly quote?: { readonly id: string; readonly nowMs: number };
  /** Chain mode: the claim this payout is for. One claim gets one payout, ever. */
  readonly claim?: ClaimRecord;
}

/** What the partner keeps about a claim it accepted. It holds nothing personal. */
export interface ClaimRecord {
  /** Of the pay request, to tell a repeat from another request. */
  readonly requestHash: string;
  readonly claim: AcceptedClaim;
  /** The slot the claim was checked at: no later read may be older. */
  readonly slot: bigint;
}

export interface ClaimPayout {
  readonly payout: Payout;
  readonly record: ClaimRecord;
}

export type SavePayoutOutcome = 'saved' | 'claim_taken' | 'quote_expired' | 'quote_already_used';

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
  /**
   * With `startedAt`, releases only the claim this request made: the record must still be
   * `in_progress` with that `createdAt`, so a completed result is never deleted. Two claims in the
   * same millisecond look alike; a claim token would close that, the mock accepts the limit.
   * Without `startedAt`, deletes unconditionally (test hook).
   */
  forgetIdempotencyKey(key: string, startedAt?: number): Promise<void>;

  /**
   * Saves a payout and, with `options.quote`, spends that quote. Implementations must keep five
   * steps atomic: the claim-taken check, the already-used check, the expiry check (in that order),
   * consuming the quote and saving the payout. A refusal or a throw changes nothing: no payout,
   * quote still unconsumed.
   * Throws for an unknown quote or a payout id that already exists.
   */
  savePayout(payout: Payout, options?: SavePayoutOptions): Promise<SavePayoutOutcome>;
  findClaimPayout(claim: string): Promise<ClaimPayout | undefined>;
  listClaimPayouts(): Promise<readonly ClaimPayout[]>;
  /** Moves a `pending` payout, atomically; `undefined` if it was no longer `pending`. */
  settlePayout(id: string, status: 'paid' | 'failed', at: number): Promise<Payout | undefined>;
  findPayoutById(id: string): Promise<Payout | undefined>;
  findLatestPayoutByReference(reference: string): Promise<Payout | undefined>;
  findDedupedPayoutByReference(reference: string): Promise<Payout | undefined>;
  listPayoutsByReference(reference: string): Promise<readonly Payout[]>;
  forgetReferenceDedupe(reference: string): Promise<void>;
  listPayouts(): Promise<readonly Payout[]>;

  /** Throws if the id already exists: a saved quote's terms never change. */
  saveQuote(quote: Quote): Promise<void>;
  findQuote(id: string): Promise<Quote | undefined>;
  isQuoteConsumed(quoteId: string): Promise<boolean>;
  /**
   * Moves a paid payout to reversed. Atomic: the state check and the write have no await between
   * them, so two concurrent reversals cannot both win.
   */
  reversePayout(
    id: string,
    reason: ReversalReason,
    reversedAt: number,
  ): Promise<ReversePayoutOutcome>;
}

export type ReversePayoutOutcome =
  | { readonly kind: 'not_found' }
  | { readonly kind: 'invalid_state'; readonly status: PayoutStatus }
  | { readonly kind: 'already_reversed'; readonly payout: Payout }
  | { readonly kind: 'reversed'; readonly payout: Payout };

/** Outbound payout event port. `publish` returns at once; delivery happens in the background. */
export interface PayoutEventSink {
  publish(payout: Payout): void;
}

/**
 * Partner-neutral port consumed by payout workflows (events added in a later PR).
 *
 * Rule for every partner (ADR 0014): a quote a payout has spent is reported as used, never as
 * `quote_expired`, even after its expiry. Callers read `quote_expired` as proof that nothing was
 * debited for that quote, and pay again with a new one.
 */
export interface PartnerPort {
  readonly capabilities: PartnerCapabilities;
  submit(intent: SubmitPayoutIntent): Promise<Result<SubmitPayoutResult, SubmitError>>;
  enquire(reference: string): Promise<Result<Payout, EnquireError>>;
  quote(request: CreateQuoteRequest): Promise<Result<Quote, QuoteError>>;
}

/** Accounts at finalized commitment. A node that gives no usable answer makes `read` throw. */
export interface FinalizedAccounts {
  read(
    addresses: ReadonlyArray<Address>,
    options: { readonly minContextSlot?: bigint | undefined },
    signal?: AbortSignal,
  ): Promise<{ readonly slot: bigint; readonly accounts: ReadonlyArray<RawAccount | null> }>;
}

/** `landed` is finalized and successful; anything else means: look at the claim again. */
export type SendOutcome =
  | { readonly landed: true; readonly slot: bigint }
  | { readonly landed: false; readonly reason: string };

export interface ClaimSender {
  send(instruction: Instruction, signal?: AbortSignal): Promise<SendOutcome>;
}

import type {
  ClaimFacts,
  ClaimRecord,
  ClaimTransitionRow,
  PostSettlementAdjustment,
} from '../domain/claims.js';
import type { ClaimState } from '../domain/claim-lifecycle.js';
import type { BoundQuote, ConfirmedRateRow, FxTerms } from '../domain/fx.js';
import type { AccountKind, Currency, EntryInput, Totals } from '../domain/journal.js';

export interface NewTransaction {
  readonly id: string;
  readonly kind: string;
  readonly claimId: string | null;
  readonly currency: Currency;
  readonly entries: readonly EntryInput[];
}

/** A `post_settlement_adjustment` row before it is stored (no `createdAt` yet). */
export interface NewPostSettlementAdjustment {
  readonly id: string;
  readonly claimId: string;
  readonly partnerPayoutId: string;
  readonly reason: PostSettlementAdjustment['reason'];
  readonly refundTxnId: string;
}

export interface IdempotencyKeyRow {
  readonly requestHash: string;
  readonly txnId: string;
}

export type KeyClaim =
  | { readonly outcome: 'claimed' }
  | { readonly outcome: 'exists'; readonly requestHash: string; readonly txnId: string };

/** Operations available inside one atomic unit of work. */
export interface LedgerTx {
  /**
   * Serialises writers of these scopes, so a read-check-write on them cannot interleave. The
   * implementation takes the locks in one fixed order, whatever order `scopes` arrives in.
   */
  lockScopes(scopes: readonly string[]): Promise<void>;
  /** Records the key, or reports the earlier use of it. Safe against concurrent callers. */
  claimIdempotencyKey(key: string, requestHash: string, txnId: string): Promise<KeyClaim>;
  /** The earlier row for a key, or undefined when the key was never claimed. */
  findIdempotencyKey(key: string): Promise<IdempotencyKeyRow | undefined>;
  /**
   * Writes the transaction and its entries. Rule it must enforce: a scope never mixes
   * currencies. Throws `CurrencyMismatch` when a touched scope already holds another currency.
   */
  insertTransaction(txn: NewTransaction): Promise<void>;
  /** True when the scope already holds a currency other than this one. */
  holdsOtherCurrency(scope: string, currency: Currency): Promise<boolean>;
  scopeTotals(scope: string): Promise<Partial<Record<AccountKind, Totals>>>;

  /** Serialises writers of one claim's status, until the unit of work ends. */
  lockClaim(claimId: string): Promise<void>;
  /** Writes the claim once; `exists` when the id is already taken (by any record). */
  insertClaim(claim: ClaimRecord): Promise<'inserted' | 'exists'>;
  findClaim(claimId: string): Promise<ClaimRecord | undefined>;
  /** The claim's highest-`seq` transition, or undefined while it is still `requested`. */
  latestClaimTransition(claimId: string): Promise<ClaimTransitionRow | undefined>;
  insertClaimTransition(row: ClaimTransitionRow): Promise<void>;
  /**
   * Totals of the claim's postings on `reserved` accounts: `debits` = everything ever set aside
   * for it, `credits` = everything that ever left. Must see the current unit of work's own writes.
   */
  claimReservedTotals(claimId: string): Promise<Totals>;
  /**
   * Totals of the claim's postings on `released` accounts: `debits` = everything ever released,
   * `credits` = everything refunded back. The L1 guard on refunds reads this.
   */
  claimReleasedTotals(claimId: string): Promise<Totals>;
  /** Totals of the claim's postings on `fx_adjustment` accounts (debits = everything booked). */
  claimFxTotals(claimId: string): Promise<Totals>;
  /** Writes one post-settlement adjustment (a reversal after the claim already `settled`). */
  insertPostSettlementAdjustment(row: NewPostSettlementAdjustment): Promise<void>;
  /** The adjustment for one payout, or undefined when the reversal has not been recorded. */
  findPostSettlementAdjustment(
    claimId: string,
    partnerPayoutId: string,
  ): Promise<PostSettlementAdjustment | undefined>;
  /** Every recorded reversal for the claim, oldest first. */
  listPostSettlementAdjustments(claimId: string): Promise<PostSettlementAdjustment[]>;

  findFxTerms(claimId: string): Promise<FxTerms | undefined>;
  insertFxTerms(claimId: string, terms: FxTerms): Promise<void>;
  insertConfirmedRate(claimId: string, row: ConfirmedRateRow): Promise<void>;
  /** The claim's confirmed rates, by `seq`. */
  listConfirmedRates(claimId: string): Promise<ConfirmedRateRow[]>;
  /** The quote under this id, whichever claim holds it. */
  findQuote(quoteId: string): Promise<{ claimId: string; quote: BoundQuote } | undefined>;
  /** `exists` when the quote id is already taken (by any claim). */
  insertQuote(claimId: string, quote: BoundQuote): Promise<'inserted' | 'exists'>;
  /** The claim's quotes, in the order they were bound. */
  listQuotes(claimId: string): Promise<BoundQuote[]>;
}

/** Port: the use cases know this interface, never a database driver. */
export interface LedgerRepository {
  /**
   * Runs `work` atomically: all effects commit together, or none do. The implementation may run
   * `work` again after a transient failure (deadlock, lock timeout), so `work` must be safe to
   * repeat: it may only touch the database through the `LedgerTx` it is given.
   */
  withTransaction<T>(work: (tx: LedgerTx) => Promise<T>): Promise<T>;
}

export interface ClaimFactsQuery {
  /** Claims to read; ids the ledger never opened are left out of the answer. */
  readonly claimIds: readonly string[];
  /** Also read every claim with a payout booked in `[bookedFrom, bookedTo)`, unix ms. */
  readonly bookedFrom: number;
  readonly bookedTo: number;
}

export interface PeriodFactsQuery {
  /** The period scope whose unused cap is wanted. */
  readonly scope: string;
  /** Claims to read; ids the ledger never opened are left out of the answer. */
  readonly claimIds: readonly string[];
}

export interface ClaimCapFact {
  readonly claimId: string;
  readonly state: ClaimState;
  /** A reserve was posted, so the scope's unused cap already accounts for this claim. */
  readonly hasReserve: boolean;
  /** Money came back: a `reversed` claim, or a refund booked on a `settled` one. */
  readonly reversed: boolean;
}

export interface PeriodFacts {
  readonly unused: bigint;
  readonly claims: readonly ClaimCapFact[];
}

/** Read-only: what a caller deciding on a new claim needs, from one database snapshot. */
export interface PeriodFactsReader {
  periodFacts(query: PeriodFactsQuery): Promise<PeriodFacts>;
}

export interface ClaimTime {
  readonly claimId: string;
  readonly state: ClaimState;
  /** When the unbroken run in `state` began, unix ms; the claim's creation before any move. */
  readonly sinceMs: number;
  /** In `fx_hold`: the FIRST hold plus the claim's own TTL, as the payout workflow counts it. */
  readonly holdEndsAtMs: number | null;
}

export interface ClaimTimes {
  /** The database clock, read in the same snapshot as the claims. */
  readonly nowMs: number;
  /** Ids the ledger never opened are left out. */
  readonly claims: readonly ClaimTime[];
}

/** Read-only: what of a claim is still set aside, whatever its status says. */
export interface ClaimReserveReader {
  /** Zero for a claim the ledger does not know. */
  claimReserve(claimId: string): Promise<bigint>;
}

/** Read-only: how long each claim has been where it is. */
export interface ClaimTimesReader {
  claimTimes(query: { readonly claimIds: readonly string[] }): Promise<ClaimTimes>;
}

/** A claim's facts, with what of it is set aside and when things happened, unix ms. */
export interface ScopedClaimFacts extends ClaimFacts {
  readonly openedAt: number;
  /** When the unbroken run in the current state began. */
  readonly statusAt: number;
  readonly reserve: bigint;
  /** The first reserve; `null` if nothing was ever set aside. */
  readonly reservedAt: number | null;
  /** The last time a reserve was given back; `null` if never. */
  readonly returnedAt: number | null;
}

/** Read-only: every claim whose scope matches, for the comparison with the chain. */
export interface ScopedClaimsReader {
  /** `scopePattern` is a regular expression. All claims come from one database snapshot. */
  claimsByScope(query: { readonly scopePattern: string }): Promise<readonly ScopedClaimFacts[]>;
}

/** Read-only port, apart from `LedgerRepository`: it takes no lock and can write nothing. */
export interface LedgerReader {
  /** All claims come from one database snapshot. */
  claimFacts(query: ClaimFactsQuery): Promise<readonly ClaimFacts[]>;
}

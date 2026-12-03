import type { ClaimRecord, ClaimTransitionRow } from '../domain/claims.js';
import type { AccountKind, Currency, EntryInput, Totals } from '../domain/journal.js';

export interface NewTransaction {
  readonly id: string;
  readonly kind: string;
  readonly claimId: string | null;
  readonly currency: Currency;
  readonly entries: readonly EntryInput[];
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
  /**
   * Writes the transaction and its entries. Rule it must enforce: a scope never mixes
   * currencies. Throws `CurrencyMismatch` when a touched scope already holds another currency.
   */
  insertTransaction(txn: NewTransaction): Promise<void>;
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

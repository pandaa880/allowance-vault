import type {
  LedgerRepository,
  LedgerTx,
  NewPostSettlementAdjustment,
  NewTransaction,
} from '../../src/application/ports.js';
import type { ClaimRecord, ClaimTransitionRow } from '../../src/domain/claims.js';

/** A transaction that behaves like `inner`; subclass it to change one method. */
export class DelegatingTx implements LedgerTx {
  constructor(protected readonly inner: LedgerTx) {}
  lockScopes = (scopes: readonly string[]) => this.inner.lockScopes(scopes);
  claimIdempotencyKey = (key: string, hash: string, txnId: string) =>
    this.inner.claimIdempotencyKey(key, hash, txnId);
  findIdempotencyKey = (key: string) => this.inner.findIdempotencyKey(key);
  insertTransaction(txn: NewTransaction): Promise<void> {
    return this.inner.insertTransaction(txn);
  }
  scopeTotals(scope: string): ReturnType<LedgerTx['scopeTotals']> {
    return this.inner.scopeTotals(scope);
  }
  lockClaim = (claimId: string) => this.inner.lockClaim(claimId);
  insertClaim = (claim: ClaimRecord) => this.inner.insertClaim(claim);
  findClaim = (claimId: string) => this.inner.findClaim(claimId);
  latestClaimTransition = (claimId: string) => this.inner.latestClaimTransition(claimId);
  insertClaimTransition = (row: ClaimTransitionRow) => this.inner.insertClaimTransition(row);
  claimReservedTotals = (claimId: string) => this.inner.claimReservedTotals(claimId);
  claimReleasedTotals = (claimId: string) => this.inner.claimReleasedTotals(claimId);
  claimFxTotals = (claimId: string) => this.inner.claimFxTotals(claimId);
  insertPostSettlementAdjustment = (row: NewPostSettlementAdjustment) =>
    this.inner.insertPostSettlementAdjustment(row);
  findPostSettlementAdjustment = (claimId: string, partnerPayoutId: string) =>
    this.inner.findPostSettlementAdjustment(claimId, partnerPayoutId);
  listPostSettlementAdjustments = (claimId: string) =>
    this.inner.listPostSettlementAdjustments(claimId);
}

/** `inner`, with every unit of work running on `wrap(tx)`. */
export const wrapRepository = (
  inner: LedgerRepository,
  wrap: (tx: LedgerTx) => LedgerTx,
): LedgerRepository => ({
  withTransaction: (work) => inner.withTransaction((tx) => work(wrap(tx))),
});

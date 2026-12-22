import { randomUUID } from 'node:crypto';
import type { ClaimPosting, Ledger } from '../../src/application/ledger.js';
import type { AdjustmentReason } from '../../src/domain/claims.js';
import type { Result } from '../../src/domain/result.js';

/** Unequal, recognisable amounts (spec 05b): the funded cap and one claim. */
export const FUNDED = 1_000_000n;
export const CLAIM = 123_456n;

export const valueOf = <T>(outcome: Result<T, { readonly kind: string }>): T => {
  if (!outcome.ok) throw new Error(`expected ok, got ${outcome.error.kind}`);
  return outcome.value;
};

export interface ClaimFixture {
  readonly claimId: string;
  readonly scope: string;
  readonly currency: 'USDC';
  readonly amount: bigint;
  /** A reserve / settle / release posting for this claim, under a fresh key unless given. */
  readonly posting: (key?: string) => ClaimPosting;
}

export interface ReverseOptions {
  readonly partnerPayoutId?: string;
  /** The period open now; defaults to the claim's own period. */
  readonly currentScope?: string;
  readonly adjustmentReason?: AdjustmentReason;
}

/** Builders for the claim lifecycle the reversal, fx and property tests share. */
export function reversalFixtures(ledger: Ledger) {
  const fundedScope = async (amount: bigint = FUNDED): Promise<string> => {
    const scope = `period-${randomUUID()}`;
    valueOf(
      await ledger.fundAllowance({
        idempotencyKey: randomUUID(),
        scope,
        currency: 'USDC',
        amount,
      }),
    );
    return scope;
  };

  /** Records a claim in `scope` (status `requested`, nothing reserved). */
  const openClaimIn = async (scope: string, amount: bigint = CLAIM): Promise<ClaimFixture> => {
    const record = { claimId: randomUUID(), scope, currency: 'USDC', amount } as const;
    valueOf(await ledger.openClaim(record));
    return { ...record, posting: (key = randomUUID()) => ({ ...record, idempotencyKey: key }) };
  };

  const openedClaim = async (
    amount: bigint = CLAIM,
    funded: bigint = FUNDED,
  ): Promise<ClaimFixture> => openClaimIn(await fundedScope(funded), amount);

  /** `reserved`: the reserve is posted and the status follows. */
  const reserve = async (claim: ClaimFixture): Promise<void> => {
    valueOf(await ledger.reserveClaim(claim.posting()));
    valueOf(await ledger.applyClaimEvent(claim.claimId, { type: 'reserved' }));
  };

  /** `paid`: the partner paid (signed receipt) and the reserve was released into `released`. */
  const pay = async (claim: ClaimFixture, receiptVerified = true): Promise<void> => {
    valueOf(await ledger.settleClaim(claim.posting()));
    valueOf(await ledger.applyClaimEvent(claim.claimId, { type: 'partner_paid', receiptVerified }));
  };

  const reserveAndPay = async (claim: ClaimFixture): Promise<ClaimFixture> => {
    await reserve(claim);
    await pay(claim);
    return claim;
  };

  /** A funded period with one claim reserved, settled in the journal and `paid`. */
  const paidClaim = async (
    amount: bigint = CLAIM,
    funded: bigint = FUNDED,
  ): Promise<ClaimFixture> => reserveAndPay(await openedClaim(amount, funded));

  /** As `paidClaim`, then reconciled by a statement line: status `settled`. */
  const settledClaim = async (
    amount: bigint = CLAIM,
    funded: bigint = FUNDED,
  ): Promise<ClaimFixture> => {
    const claim = await paidClaim(amount, funded);
    valueOf(await ledger.applyClaimEvent(claim.claimId, { type: 'reconciled' }));
    return claim;
  };

  /** The claim's reserve then a partner failure with the reserve released: `failed`. */
  const failedClaim = async (): Promise<ClaimFixture> => {
    const claim = await openedClaim();
    await reserve(claim);
    valueOf(await ledger.applyClaimEvent(claim.claimId, { type: 'partner_failed' }));
    valueOf(await ledger.releaseClaim(claim.posting()));
    return claim;
  };

  const reverse = (claim: ClaimFixture, options: ReverseOptions = {}) =>
    ledger.reverseClaim({
      claimId: claim.claimId,
      partnerPayoutId: options.partnerPayoutId ?? randomUUID(),
      currentScope: options.currentScope ?? claim.scope,
      adjustmentReason: options.adjustmentReason ?? 'bank_return',
    });

  return {
    fundedScope,
    openClaimIn,
    openedClaim,
    reserve,
    pay,
    reserveAndPay,
    paidClaim,
    settledClaim,
    failedClaim,
    reverse,
  };
}

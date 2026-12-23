import type { ClaimFact, Facts } from './facts.js';

/** Each claim once, by claim id. A `failed` claim is not counted anywhere. */
export function countedClaims(claims: readonly ClaimFact[]): ClaimFact[] {
  const live = claims.filter((claim) => claim.status !== 'failed');
  return [...new Map(live.map((claim) => [claim.claimId, claim])).values()];
}

export const totalOf = (claims: readonly ClaimFact[]): bigint =>
  claims.reduce((sum, claim) => sum + claim.amount, 0n);

export const isPaidAndUnreversed = (claim: ClaimFact): boolean =>
  (claim.status === 'paid' || claim.status === 'settled') && !claim.reversed;

/**
 * The ledger's unused cap, less the permitted claims of this period it has not reserved yet. Once
 * there is a reserve entry the ledger's figure already includes the claim.
 */
export function unusedCap(facts: Facts): bigint {
  const pending = countedClaims(facts.claims).filter(
    (claim) => claim.period === facts.period && !claim.hasReserve,
  );
  return facts.unusedCap - totalOf(pending);
}

import { countedClaims, isPaidAndUnreversed, totalOf, unusedCap } from './counting.js';
import type { Facts } from './facts.js';
import type { Policy } from './policy.js';
import type { Reason } from './reasons.js';
import type { Route } from './route.js';

export interface Terms {
  readonly amount: bigint;
  readonly facts: Facts;
  readonly policy: Policy;
  /** Unix ms, from the database clock. */
  readonly now: number;
}

/** A rate set in the future, or a time that is not a number, counts as expired. */
const rateIsCurrent = ({ policy, now }: Terms): boolean => {
  if (policy.rate === null) return false;
  const age = now - policy.rate.setAt;
  return age >= 0 && age <= policy.rateTtlMs;
};

/** The denials that need no model answer. `route` is null when a repeat has no usable source. */
export function termReasons(route: Route | null, terms: Terms): Reason[] {
  const reasons: Reason[] = [];
  const enabled: readonly Route[] = terms.policy.enabledRoutes;
  if (route !== null && !enabled.includes(route)) reasons.push('route_not_available');
  if (route === 'PARTNER' && !rateIsCurrent(terms)) reasons.push('no_current_rate');
  if (terms.amount > unusedCap(terms.facts)) reasons.push('over_cap');
  return reasons;
}

/** The approval rules that depend on who is paid. */
export function recipientReasons(recipientId: string, terms: Terms): Reason[] {
  const { amount, facts, policy, now } = terms;
  const mine = countedClaims(facts.claims).filter((claim) => claim.recipientId === recipientId);
  const thisPeriod = mine.filter((claim) => claim.period === facts.period);
  const reasons: Reason[] = [];
  if (totalOf(thisPeriod) + amount > policy.perRecipientPeriodLimit) {
    reasons.push('over_recipient_limit');
  }
  if (!mine.some(isPaidAndUnreversed)) reasons.push('no_earlier_payout');
  // Negated `>`, so a time that is not a number counts as recent.
  const recent = mine.some(
    (claim) => claim.amount === amount && !(now - claim.permittedAt > policy.duplicateWindowMs),
  );
  if (recent) reasons.push('duplicate');
  return reasons;
}

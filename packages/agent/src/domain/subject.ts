import { countedClaims, isPaidAndUnreversed } from './counting.js';
import type { Facts, Member } from './facts.js';
import type { Reason } from './reasons.js';
import type { PayoutRequest } from './request.js';
import type { Route } from './route.js';

/** Where a request would send money, as far as our own records can say. */
export interface Subject {
  readonly route: Route | null;
  readonly recipient: Member | null;
  readonly reasons: readonly Reason[];
}

export const activeMember = (facts: Facts, id: string): Member | null =>
  facts.members.find((member) => member.id === id && !member.removed) ?? null;

/** A repeat copies recipient and route from a paid, unreversed claim of this sender. */
export function repeatSubject(
  request: Extract<PayoutRequest, { kind: 'repeat' }>,
  facts: Facts,
): Subject {
  const source = countedClaims(facts.claims).find((claim) => claim.claimId === request.paymentId);
  if (!source || !isPaidAndUnreversed(source)) {
    // Nothing is copied from an unusable source, so the decision reveals nothing about it.
    return { route: null, recipient: null, reasons: ['repeat_source_invalid'] };
  }
  const recipient = activeMember(facts, source.recipientId);
  return { route: source.route, recipient, reasons: recipient ? [] : ['unknown_recipient'] };
}

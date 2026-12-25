import type {
  EnquireError,
  Payout,
  Result,
  SubmitError,
  SubmitPayoutResult,
} from '@allowance-vault/mock-partner';
import { matchesBoundQuote, type QuoteRef } from './fx.js';
import type { PartnerAnswer, PayoutClaim } from './payout.js';

/** The quote bound to the claim, which a payout must have spent. */
type Bound = Pick<QuoteRef, 'quoteId' | 'targetPaise'>;

/** Statuses below 500 that still mean "no answer yet": a timeout and a rate limit. */
const AMBIGUOUS_CLIENT_STATUSES: ReadonlySet<number> = new Set([408, 429]);

/**
 * The partner's reply to a pay call. Anything that is not a definite answer is `unknown`, because a
 * timeout, a 408, a 429 or a 5xx may come after the debit. Another 4xx is not proof that nothing
 * was paid either, so it stops the workflow (funds stay reserved) instead of counting as failed.
 */
export function answerToSubmit(
  reply: Result<SubmitPayoutResult, SubmitError>,
  claim: PayoutClaim,
  bound: Bound | null = null,
  /** What the partner knows the claim by: its address, for a claim on chain. */
  expected: string = claim.claimId,
): PartnerAnswer {
  if (reply.ok) {
    const { reference, payoutId, status } = reply.value;
    if (reference !== expected) return otherClaim(payoutId, reference, expected);
    return checkQuote(answerForStatus(status, payoutId), reply.value, bound);
  }
  const error = reply.error;
  if (error.kind === 'QuoteExpired') return { kind: 'quote_expired' };
  if (error.kind === 'IdempotencyConflict' || error.kind === 'ValidationError') {
    return { kind: 'needs_attention', reason: `${error.kind}: ${error.message}` };
  }
  if (error.kind === 'UnexpectedStatus') {
    const reason = `HTTP ${error.status}: ${error.message}`;
    const noAnswerYet = error.status >= 500 || AMBIGUOUS_CLIENT_STATUSES.has(error.status);
    return noAnswerYet ? { kind: 'unknown', reason } : { kind: 'needs_attention', reason };
  }
  // Timeout, TransportError, MalformedResponse, InProgress, and any kind added later: the payout
  // may exist, so the safe reading is "unknown, ask before paying again".
  return { kind: 'unknown', reason: `${error.kind}: ${error.message}` };
}

/**
 * The partner's reply to an enquiry by reference. The payout must be for this claim, in its amount
 * and currency; otherwise settling would book money we did not ask for.
 */
export function answerToEnquiry(
  reply: Result<Payout, EnquireError>,
  claim: PayoutClaim,
  bound: Bound | null = null,
  expected: string = claim.claimId,
): PartnerAnswer {
  if (reply.ok) {
    const payout = reply.value;
    if (payout.reference !== expected) return otherClaim(payout.id, payout.reference, expected);
    if (payout.amount !== claim.amount || payout.currency !== claim.currency) {
      return {
        kind: 'needs_attention',
        reason: `payout ${payout.id} is ${payout.amount} ${payout.currency}, claim is ${claim.amount} ${claim.currency}`,
      };
    }
    return checkQuote(answerForStatus(payout.status, payout.id), payout, bound);
  }
  const error = reply.error;
  if (error.kind === 'NotFound') return { kind: 'not_found' };
  const detail = error.kind === 'UnexpectedStatus' ? `HTTP ${error.status}` : error.kind;
  return { kind: 'unknown', reason: `${detail}: ${error.message}` };
}

/** A paid payout that did not spend the bound quote needs a human, not a settle. */
function checkQuote(
  answer: PartnerAnswer,
  payout: Parameters<typeof matchesBoundQuote>[0],
  bound: Bound | null,
): PartnerAnswer {
  if (answer.kind !== 'paid' || bound === null || matchesBoundQuote(payout, bound)) return answer;
  return {
    kind: 'needs_attention',
    reason: `payout ${answer.payoutId} spent quote ${payout.quoteId} for ${payout.targetAmount}, bound is ${bound.quoteId} for ${bound.targetPaise}`,
  };
}

const otherClaim = (payoutId: string, reference: string, expected: string): PartnerAnswer => ({
  kind: 'needs_attention',
  reason: `payout ${payoutId} has reference ${reference}, claim is ${expected}`,
});

/**
 * A `reversed` payout reads as `paid`: the payout did go out, and the reversal is booked separately
 * by the `ReversalWorkflow`. Settling on a reversed answer lets the claim reach `paid` so the
 * reversal (which only books after `paid`) can then refund it (R9). Any other status added later
 * needs a human, not a guess.
 */
function answerForStatus(status: Payout['status'], payoutId: string): PartnerAnswer {
  if (status === 'paid' || status === 'failed' || status === 'pending' || status === 'reversed') {
    return { kind: status === 'reversed' ? 'paid' : status, payoutId };
  }
  return { kind: 'needs_attention', reason: `payout ${payoutId} is ${String(status)}` };
}

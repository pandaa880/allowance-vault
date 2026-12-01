import type {
  EnquireError,
  Payout,
  Result,
  SubmitError,
  SubmitPayoutResult,
} from '@allowance-vault/mock-partner';
import type { PartnerAnswer, PayoutClaim } from './payout.js';

/**
 * The partner's reply to a pay call. Anything that is not a definite answer is `unknown`, because a
 * timeout or a 5xx may come after the debit. A 4xx we did not expect is not proof that nothing was
 * paid either, so it stops the workflow (funds stay reserved) instead of being treated as failed.
 */
export function answerToSubmit(reply: Result<SubmitPayoutResult, SubmitError>): PartnerAnswer {
  if (reply.ok) return answerForStatus(reply.value.status, reply.value.payoutId);
  const error = reply.error;
  if (error.kind === 'IdempotencyConflict' || error.kind === 'ValidationError') {
    return { kind: 'needs_attention', reason: `${error.kind}: ${error.message}` };
  }
  if (error.kind === 'UnexpectedStatus') {
    const reason = `HTTP ${error.status}: ${error.message}`;
    return error.status >= 500 ? { kind: 'unknown', reason } : { kind: 'needs_attention', reason };
  }
  // Timeout, TransportError, MalformedResponse, InProgress, and any kind added later: the payout
  // may exist, so the safe reading is "unknown, ask before paying again".
  return { kind: 'unknown', reason: `${error.kind}: ${error.message}` };
}

/**
 * The partner's reply to an enquiry by reference. A payout found under our reference must match the
 * claim's amount and currency; otherwise settling would book money we did not ask for.
 */
export function answerToEnquiry(
  reply: Result<Payout, EnquireError>,
  claim: PayoutClaim,
): PartnerAnswer {
  if (reply.ok) {
    const payout = reply.value;
    if (payout.amount !== claim.amount || payout.currency !== claim.currency) {
      return {
        kind: 'needs_attention',
        reason: `payout ${payout.id} is ${payout.amount} ${payout.currency}, claim is ${claim.amount} ${claim.currency}`,
      };
    }
    return answerForStatus(payout.status, payout.id);
  }
  const error = reply.error;
  if (error.kind === 'NotFound') return { kind: 'not_found' };
  const detail = error.kind === 'UnexpectedStatus' ? `HTTP ${error.status}` : error.kind;
  return { kind: 'unknown', reason: `${detail}: ${error.message}` };
}

/**
 * `reversed` belongs to slice 2 (FR-23); until then it, like any status added later, needs a
 * human, not a guess.
 */
function answerForStatus(status: Payout['status'], payoutId: string): PartnerAnswer {
  if (status === 'paid' || status === 'failed') return { kind: status, payoutId };
  if (status === 'pending') return { kind: 'pending' };
  return { kind: 'needs_attention', reason: `payout ${payoutId} is ${status}` };
}

import { ApplicationFailure } from '@temporalio/activity';
import {
  InvalidAmount,
  UnbalancedTransaction,
  InvalidRequest as LedgerInvalidRequest,
  type ClaimEvent,
  type ClaimStatus,
  type Ledger,
} from '@allowance-vault/ledger';
import {
  InvalidRequest as PartnerInvalidRequest,
  type PartnerPort,
} from '@allowance-vault/mock-partner';
import { answerToEnquiry, answerToSubmit } from '../domain/partner-answers.js';
import {
  NEEDS_ATTENTION,
  payoutKeys,
  type PartnerAnswer,
  type PayoutClaim,
  type ReserveOutcome,
} from '../domain/payout.js';
import { claimRecordOf, InvalidPayoutClaim, parsePayoutClaim } from './payout-claim.js';

export interface PayoutActivityDeps {
  readonly ledger: Ledger;
  readonly partner: PartnerPort;
}

/**
 * Runs `work`, turning a caller bug (malformed claim or request) into a non-retryable failure.
 * Anything else a ledger or partner call throws is infrastructure (a dropped connection, a lock
 * timeout) and is left to Temporal's retries, which are safe because every posting has a key.
 */
async function finalOnBug<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (
      error instanceof InvalidPayoutClaim ||
      error instanceof LedgerInvalidRequest ||
      error instanceof InvalidAmount ||
      error instanceof UnbalancedTransaction ||
      error instanceof PartnerInvalidRequest
    ) {
      throw ApplicationFailure.nonRetryable(error.message, NEEDS_ATTENTION.input);
    }
    throw error;
  }
}

/** A ledger refusal needs a human: retrying the same request would be refused again. */
const refused = (type: string, what: string, kind: string): ApplicationFailure =>
  ApplicationFailure.nonRetryable(`${what} refused: ${kind}`, type);

/** A settle or release posting; a refusal (e.g. L1's `ClaimNotReserved`) stops the workflow. */
function postExit(claim: PayoutClaim, key: string, post: Ledger['settleClaim']): Promise<void> {
  return finalOnBug(async () => {
    const outcome = await post({ ...claimRecordOf(claim), idempotencyKey: key });
    if (!outcome.ok) throw refused(NEEDS_ATTENTION.posting, key, outcome.error.kind);
  });
}

export function createPayoutActivities({ ledger, partner }: PayoutActivityDeps) {
  return {
    /** Records the claim. Replaying the same claim is fine; another claim under its id is not. */
    openClaim: (claim: PayoutClaim): Promise<void> =>
      finalOnBug(async () => {
        const outcome = await ledger.openClaim(claimRecordOf(claim));
        if (!outcome.ok) throw refused(NEEDS_ATTENTION.claim, 'open claim', outcome.error.kind);
      }),

    /** The claim's stored status, read before anything is posted. */
    claimStatus: (claimId: string): Promise<ClaimStatus> =>
      finalOnBug(async () => {
        const outcome = await ledger.claimStatus(claimId);
        if (!outcome.ok) throw refused(NEEDS_ATTENTION.claim, 'claim status', outcome.error.kind);
        return outcome.value.status;
      }),

    /**
     * Sets the amount aside. Over the period cap is an answer (`refused`), not an error. `replayed`
     * means this key was posted before, by an earlier run or an attempt whose reply was lost.
     */
    reserveClaim: (claim: PayoutClaim): Promise<ReserveOutcome> =>
      finalOnBug(async () => {
        const key = payoutKeys.reserve(claim.claimId);
        const outcome = await ledger.reserveClaim({ ...claimRecordOf(claim), idempotencyKey: key });
        if (outcome.ok) return outcome.value.status;
        if (outcome.error.kind === 'OverCommitted') return 'refused';
        throw refused(NEEDS_ATTENTION.posting, key, outcome.error.kind);
      }),

    /** Records one lifecycle event. A contradiction (e.g. paid after failed) stops the workflow. */
    applyClaimEvent: (claimId: string, event: ClaimEvent): Promise<ClaimStatus> =>
      finalOnBug(async () => {
        const outcome = await ledger.applyClaimEvent(claimId, event);
        if (!outcome.ok) {
          throw refused(NEEDS_ATTENTION.transition, `event ${event.type}`, outcome.error.kind);
        }
        return outcome.value.status;
      }),

    /**
     * One pay call: reference = claim id, the same idempotency key on every call. Never throws for
     * an unknown outcome; the workflow decides what to do with the answer.
     */
    submitPayout: (input: PayoutClaim): Promise<PartnerAnswer> =>
      finalOnBug(async () => {
        const claim = parsePayoutClaim(input);
        const reply = await partner.submit({
          idempotencyKey: payoutKeys.partner(claim.claimId),
          amount: claim.amount,
          currency: claim.currency,
          reference: claim.claimId,
        });
        return answerToSubmit(reply, claim);
      }),

    /** Asks the partner what happened to the claim's payout. Read-only. */
    enquirePayout: (input: PayoutClaim): Promise<PartnerAnswer> =>
      finalOnBug(async () => {
        const claim = parsePayoutClaim(input);
        return answerToEnquiry(await partner.enquire(claim.claimId), claim);
      }),

    /** The partner paid: `reserved → released`, keyed per payout so a second payout is refused. */
    settleClaim: (claim: PayoutClaim, payoutId: string): Promise<void> =>
      postExit(claim, payoutKeys.settle(claim.claimId, payoutId), (cmd) => ledger.settleClaim(cmd)),

    /** The partner failed: the reserve goes back to the period's cap. */
    releaseClaim: (claim: PayoutClaim): Promise<void> =>
      postExit(claim, payoutKeys.release(claim.claimId), (cmd) => ledger.releaseClaim(cmd)),
  };
}

export type PayoutActivities = ReturnType<typeof createPayoutActivities>;

import { ApplicationFailure } from '@temporalio/activity';
import {
  CURRENCIES,
  InvalidAmount,
  InvalidRequest as LedgerInvalidRequest,
  type ClaimEvent,
  type ClaimRecord,
  type ClaimStatus,
  type Ledger,
} from '@allowance-vault/ledger';
import {
  InvalidRequest as PartnerInvalidRequest,
  type PartnerPort,
} from '@allowance-vault/mock-partner';
import { z } from 'zod';
import { answerToEnquiry, answerToSubmit } from '../domain/partner-answers.js';
import {
  NEEDS_ATTENTION,
  payoutKeys,
  type PartnerAnswer,
  type PayoutClaim,
} from '../domain/payout.js';

export interface PayoutActivityDeps {
  readonly ledger: Ledger;
  readonly partner: PartnerPort;
}

/** Workflow input is untrusted JSON: parsed before it reaches the ledger or the partner. */
const payoutClaimSchema = z.strictObject({
  claimId: z.uuid(),
  scope: z.string().min(1),
  currency: z.enum(CURRENCIES),
  amount: z.string().regex(/^[1-9]\d*$/, 'amount must be a positive integer string'),
});

/** Throws a non-retryable failure for input no retry can fix. */
export function parsePayoutClaim(input: unknown): PayoutClaim {
  const parsed = payoutClaimSchema.safeParse(input);
  if (!parsed.success) {
    throw ApplicationFailure.nonRetryable(z.prettifyError(parsed.error), NEEDS_ATTENTION.input);
  }
  return parsed.data;
}

const toRecord = (claim: PayoutClaim): ClaimRecord => ({
  claimId: claim.claimId,
  scope: claim.scope,
  currency: claim.currency,
  amount: BigInt(claim.amount),
});

/**
 * Runs `work`, turning a caller bug (malformed request) into a non-retryable failure. Anything else
 * a ledger or partner call throws is infrastructure (a dropped connection, a lock timeout) and is
 * left to Temporal's retries, which are safe because every posting carries an idempotency key.
 */
async function finalOnBug<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (
      error instanceof LedgerInvalidRequest ||
      error instanceof InvalidAmount ||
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
async function postExit(
  claim: PayoutClaim,
  key: string,
  post: Ledger['settleClaim'],
): Promise<void> {
  const outcome = await finalOnBug(() => post({ ...toRecord(claim), idempotencyKey: key }));
  if (!outcome.ok) throw refused(NEEDS_ATTENTION.posting, key, outcome.error.kind);
}

export function createPayoutActivities({ ledger, partner }: PayoutActivityDeps) {
  return {
    /** Records the claim. Replaying the same claim is fine; another claim under its id is not. */
    async openClaim(input: PayoutClaim): Promise<void> {
      const claim = parsePayoutClaim(input);
      const outcome = await finalOnBug(() => ledger.openClaim(toRecord(claim)));
      if (!outcome.ok) throw refused(NEEDS_ATTENTION.claim, 'open claim', outcome.error.kind);
    },

    /** Sets the amount aside. Over the period cap is an answer (`refused`), not an error. */
    async reserveClaim(claim: PayoutClaim): Promise<'reserved' | 'refused'> {
      const key = payoutKeys.reserve(claim.claimId);
      const outcome = await finalOnBug(() =>
        ledger.reserveClaim({ ...toRecord(claim), idempotencyKey: key }),
      );
      if (outcome.ok) return 'reserved';
      if (outcome.error.kind === 'OverCommitted') return 'refused';
      throw refused(NEEDS_ATTENTION.posting, key, outcome.error.kind);
    },

    /** Records one lifecycle event. A contradiction (e.g. paid after failed) stops the workflow. */
    async applyClaimEvent(claimId: string, event: ClaimEvent): Promise<ClaimStatus> {
      const outcome = await finalOnBug(() => ledger.applyClaimEvent(claimId, event));
      if (!outcome.ok) {
        throw refused(NEEDS_ATTENTION.transition, `event ${event.type}`, outcome.error.kind);
      }
      return outcome.value.status;
    },

    /**
     * One pay call: reference = claim id, the same idempotency key on every call. Never throws for
     * an unknown outcome; the workflow decides what to do with the answer.
     */
    async submitPayout(claim: PayoutClaim): Promise<PartnerAnswer> {
      const reply = await finalOnBug(() =>
        partner.submit({
          idempotencyKey: payoutKeys.partner(claim.claimId),
          amount: claim.amount,
          currency: claim.currency,
          reference: claim.claimId,
        }),
      );
      return answerToSubmit(reply);
    },

    /** Asks the partner what happened to the claim's payout. Read-only. */
    async enquirePayout(claim: PayoutClaim): Promise<PartnerAnswer> {
      const reply = await finalOnBug(() => partner.enquire(claim.claimId));
      return answerToEnquiry(reply, claim);
    },

    /** The partner paid: `reserved → released`, keyed per payout so a second payout is refused. */
    settleClaim: (claim: PayoutClaim, payoutId: string): Promise<void> =>
      postExit(claim, payoutKeys.settle(claim.claimId, payoutId), (cmd) => ledger.settleClaim(cmd)),

    /** The partner failed: the reserve goes back to the period's cap. */
    releaseClaim: (claim: PayoutClaim): Promise<void> =>
      postExit(claim, payoutKeys.release(claim.claimId), (cmd) => ledger.releaseClaim(cmd)),
  };
}

export type PayoutActivities = ReturnType<typeof createPayoutActivities>;

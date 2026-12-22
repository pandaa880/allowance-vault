import { ApplicationFailure } from '@temporalio/activity';
import {
  InvalidAmount,
  UnbalancedTransaction,
  InvalidRequest as LedgerInvalidRequest,
  type ClaimEvent,
  type ClaimRejection,
  type ClaimRecord,
  type ClaimState,
  type ClaimStatus,
  type Ledger,
  type PostRejection,
  type ReverseClaimInput,
  type ReverseClaimResult,
  type TransitionRejection,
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

export interface ReversalActivityDeps {
  readonly ledger: Ledger;
  /** The scope the reversal restores against: the claim's period is no longer trustworthy inside a
   * workflow, so the caller names it (S8, R5). */
  readonly currentScopeFor: (claim: ClaimRecord) => string | Promise<string>;
}

/**
 * What a refused reversal reduces to for the workflow. The ledger's full refusals carry bigint
 * amounts (`releasedAfter`, `unusedAfter`, …) that JSON cannot serialise across the activity
 * boundary; the workflow only decides "wait or stop" from the kind, so keep that and nothing else.
 */
export type ReversalRefusal =
  | { readonly kind: 'IllegalTransition' | 'ClaimNotReleased'; readonly from: ClaimState }
  | {
      readonly kind: Exclude<
        PostRejection['kind'] | ClaimRejection['kind'] | TransitionRejection['kind'],
        'IllegalTransition' | 'ClaimNotReleased'
      >;
    };

export type ReversalOutcome =
  | { readonly ok: true; readonly value: ReverseClaimResult }
  | { readonly ok: false; readonly refusal: ReversalRefusal };

/** Adds the claim's state where the workflow needs it to tell "not yet" from "never". */
async function reversalRefusalOf(
  ledger: Ledger,
  claimId: string,
  refusal: PostRejection | ClaimRejection | TransitionRejection,
): Promise<ReversalRefusal> {
  if (refusal.kind === 'IllegalTransition') return { kind: refusal.kind, from: refusal.from };
  if (refusal.kind !== 'ClaimNotReleased') return { kind: refusal.kind };
  const view = await ledger.claimStatus(claimId);
  return view.ok
    ? { kind: refusal.kind, from: view.value.status.state }
    : { kind: view.error.kind };
}

/**
 * Books the reversal once, or says why not. `ClaimNotReleased` on a claim that reads `settled` may
 * mean the settle and reconcile committed between the refusal and the status read, so it books once
 * more. A second payout id on a reversed, settled claim is refused again and stays refused.
 */
async function bookReversal(ledger: Ledger, input: ReverseClaimInput): Promise<ReversalOutcome> {
  const first = await ledger.reverseClaim(input);
  if (first.ok) return { ok: true, value: first.value };
  const refusal = await reversalRefusalOf(ledger, input.claimId, first.error);
  if (refusal.kind !== 'ClaimNotReleased' || refusal.from !== 'settled') {
    return { ok: false, refusal };
  }
  const second = await ledger.reverseClaim(input);
  if (second.ok) return { ok: true, value: second.value };
  return { ok: false, refusal: await reversalRefusalOf(ledger, input.claimId, second.error) };
}

export function createReversalActivities({ ledger, currentScopeFor }: ReversalActivityDeps) {
  return {
    /**
     * Books the reversal. The current scope is resolved on every attempt, because the period can
     * close while the workflow waits. Refusals are answers, not errors, stripped to their kind so
     * the workflow decides whether to wait (payout not booked yet) or stop (a different payout id,
     * a failed payout) without carrying bigint amounts over the boundary.
     */
    reverseClaim: (cmd: Omit<ReverseClaimInput, 'currentScope'>): Promise<ReversalOutcome> =>
      finalOnBug(async () => {
        const record = await ledger.claimRecord(cmd.claimId);
        if (!record.ok) return { ok: false, refusal: { kind: 'UnknownClaim' } };
        const currentScope = await currentScopeFor(record.value);
        return bookReversal(ledger, { ...cmd, currentScope });
      }),
  };
}

export type ReversalActivities = ReturnType<typeof createReversalActivities>;

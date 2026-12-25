import { ApplicationFailure } from '@temporalio/activity';
import {
  InvalidAmount,
  UnbalancedTransaction,
  InvalidRequest as LedgerInvalidRequest,
  type BoundQuote,
  type ClaimEvent,
  type ClaimRejection,
  type ClaimRecord,
  type ClaimState,
  type ClaimStatus,
  type FxTerms,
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
import {
  DEFAULT_QUOTE_POLICY,
  quoteMismatch,
  type QuotePolicy,
  type QuoteRef,
} from '../domain/fx.js';
import { answerToEnquiry, answerToSubmit } from '../domain/partner-answers.js';
import {
  NEEDS_ATTENTION,
  payoutKeys,
  type PartnerAnswer,
  type PayoutClaim,
  type ReserveOutcome,
} from '../domain/payout.js';
import { ledgerClaimId } from './chain-claim.js';
import { createChainActivities, enquireForClaim, submitForClaim } from './chain-activities.js';
import type { PayoutWorkflowInput } from './workflows.js';
import {
  claimRecordOf,
  InvalidPayoutClaim,
  parsePayoutClaim,
  parsePeriodCap,
  parseRate,
} from './payout-claim.js';
import type { ChainClaims, ClaimDetails } from './ports.js';

export interface PayoutActivityDeps {
  readonly ledger: Ledger;
  readonly partner: PartnerPort;
  /** Snapshotted on a claim when its first rate is recorded. */
  readonly quotePolicy?: QuotePolicy;
  /** Both are needed for claims on chain. */
  readonly chainClaims?: ChainClaims;
  readonly claimDetails?: ClaimDetails;
}

/** A claim's FX state when a run starts paying it. */
export interface ClaimFxState {
  readonly terms: FxTerms;
  /** The last rate the family confirmed: the band anchor. */
  readonly anchorRatePaisePerUsdc: string;
  /** The last quote bound by this or an earlier run. */
  readonly quote: QuoteRef | null;
  /** Rates re-confirmed so far, so a new run does not reuse an earlier confirmation's key. */
  readonly confirmations: number;
}

const quoteRefOf = (quote: BoundQuote): QuoteRef => ({
  ...quote,
  ratePaisePerUsdc: String(quote.ratePaisePerUsdc),
  targetPaise: String(quote.targetPaise),
});

const boundQuoteOf = (quote: QuoteRef): BoundQuote => ({
  ...quote,
  ratePaisePerUsdc: BigInt(quote.ratePaisePerUsdc),
  targetPaise: BigInt(quote.targetPaise),
});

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

/** The FX steps: the ledger keeps rates and quotes, the partner prices (ADR 0014). */
function createFxActivities({
  ledger,
  partner,
  quotePolicy = DEFAULT_QUOTE_POLICY,
}: PayoutActivityDeps) {
  return {
    /**
     * Records the policy snapshot and the family's confirmed rate, once per claim; a claim that has
     * them keeps its own policy. Another first rate for the same claim is refused.
     */
    openFx: (claimId: string, confirmedRate: string): Promise<ClaimFxState> =>
      finalOnBug(async () => {
        const rate = parseRate(confirmedRate);
        const stored = await ledger.claimFx(claimId);
        if (!stored.ok) throw refused(NEEDS_ATTENTION.claim, 'claim fx', stored.error.kind);
        const terms = stored.value.terms ?? quotePolicy;
        const outcome = await ledger.recordFxTerms({
          claimId,
          terms,
          ratePaisePerUsdc: BigInt(rate),
        });
        if (!outcome.ok) throw refused(NEEDS_ATTENTION.posting, 'fx terms', outcome.error.kind);
        const anchor = stored.value.confirmedRates.at(-1)?.ratePaisePerUsdc;
        const quote = stored.value.quotes.at(-1);
        return {
          terms,
          anchorRatePaisePerUsdc: anchor === undefined ? rate : String(anchor),
          quote: quote ? quoteRefOf(quote) : null,
          confirmations: Math.max(0, stored.value.confirmedRates.length - 1),
        };
      }),

    /**
     * A new price for the claim; moves no money. A failed or slow request throws and is retried. A
     * quote that is not for this claim is never returned, so it can be neither bound nor sent.
     */
    requestQuote: (input: PayoutClaim): Promise<QuoteRef> =>
      finalOnBug(async () => {
        const claim = parsePayoutClaim(input);
        if (claim.currency !== 'USDC') {
          throw new InvalidPayoutClaim(`only USDC claims are quoted, not ${claim.currency}`);
        }
        const reply = await partner.quote({
          sourceAmount: claim.amount,
          sourceCurrency: claim.currency,
          targetCurrency: 'INR',
        });
        if (!reply.ok) {
          const { error } = reply;
          const reason = `quote request failed: ${error.kind}: ${error.message}`;
          // A success status with a body we cannot read is a bad quote, not an outage.
          const badQuote = error.kind === 'MalformedResponse' && error.status < 300;
          if (error.kind !== 'ValidationError' && !badQuote) throw new Error(reason);
          throw ApplicationFailure.nonRetryable(reason, NEEDS_ATTENTION.partner);
        }
        const mismatch = quoteMismatch(reply.value, claim);
        if (mismatch !== null) {
          throw ApplicationFailure.nonRetryable(mismatch, NEEDS_ATTENTION.partner);
        }
        const { id, ratePaisePerUsdc, targetAmount, createdAt, expiresAt } = reply.value;
        return { quoteId: id, ratePaisePerUsdc, targetPaise: targetAmount, createdAt, expiresAt };
      }),

    bindQuote: (claimId: string, quote: QuoteRef): Promise<void> =>
      finalOnBug(async () => {
        const outcome = await ledger.bindQuote({ claimId, quote: boundQuoteOf(quote) });
        if (!outcome.ok) throw refused(NEEDS_ATTENTION.posting, 'bind quote', outcome.error.kind);
      }),

    /** The new band anchor the family accepted while the claim was held. */
    recordConfirmedRate: (claimId: string, key: string, rate: string): Promise<void> =>
      finalOnBug(async () => {
        const outcome = await ledger.recordConfirmedRate({
          claimId,
          idempotencyKey: key,
          ratePaisePerUsdc: BigInt(parseRate(rate)),
        });
        if (!outcome.ok) {
          throw refused(NEEDS_ATTENTION.posting, 'confirmed rate', outcome.error.kind);
        }
      }),
  };
}

/** The payee is looked up by address and the money booked by id: they must be one claim. */
function assertClaimOfAddress(claimId: string, claimAddress: string): void {
  if (ledgerClaimId(claimAddress) !== claimId.toLowerCase()) {
    throw new InvalidPayoutClaim('the claim id is not the one of the claim address');
  }
}

/** What a claim on chain adds to the workflow's input. */
type ChainInput = NonNullable<PayoutWorkflowInput['chain']>;

/** The period's funding is the allowance's cap, raised when a claim first needs it. */
function createFundingActivities({ ledger, chainClaims, claimDetails }: PayoutActivityDeps) {
  return {
    raiseFunding: (input: PayoutClaim, claimAddress: string, periodCap: string): Promise<void> =>
      finalOnBug(async () => {
        // Before anything is reserved, so a worker that cannot finish the claim does not start it.
        if (!chainClaims || !claimDetails) {
          throw new InvalidPayoutClaim('chain mode needs the chainClaims and claimDetails ports');
        }
        const { claimId, scope, currency } = claimRecordOf(input);
        assertClaimOfAddress(claimId, claimAddress);
        const total = parsePeriodCap(periodCap);
        const outcome = await ledger.raiseFunding({ scope, currency, total });
        if (!outcome.ok) throw refused(NEEDS_ATTENTION.posting, 'funding', outcome.error.kind);
      }),
  };
}

export function createPayoutActivities(deps: PayoutActivityDeps) {
  const { ledger, partner } = deps;
  return {
    ...createFxActivities(deps),
    ...createFundingActivities(deps),
    ...createChainActivities(deps),

    /**
     * Records the claim. Replaying the same claim is fine; another claim under its id is not. A
     * claim on chain is checked first, so that a wrong input leaves no row.
     */
    openClaim: (claim: PayoutClaim, chain?: ChainInput): Promise<void> =>
      finalOnBug(async () => {
        if (chain) {
          parsePeriodCap(chain.periodCap);
          assertClaimOfAddress(claimRecordOf(claim).claimId, chain.claimAddress);
        }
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
     * One pay call: reference = claim id (a claim on chain: its address, plus the payee), the same
     * idempotency key on every call, the bound quote. Never throws for an unknown outcome; the
     * workflow decides what to do with the answer.
     */
    submitPayout: (
      input: PayoutClaim,
      quote: QuoteRef,
      claimAddress?: string,
    ): Promise<PartnerAnswer> =>
      finalOnBug(async () => {
        const claim = parsePayoutClaim(input);
        if (claimAddress !== undefined) {
          const { claimDetails } = deps;
          return submitForClaim({ partner, claimDetails, claim, quote, claimAddress });
        }
        const reply = await partner.submit({
          idempotencyKey: payoutKeys.partner(claim.claimId),
          amount: claim.amount,
          currency: claim.currency,
          reference: claim.claimId,
          quoteId: quote.quoteId,
        });
        return answerToSubmit(reply, claim, quote);
      }),

    /** Asks the partner what happened to the claim's payout. Read-only. */
    enquirePayout: (
      input: PayoutClaim,
      quote: QuoteRef | null,
      claimAddress?: string,
    ): Promise<PartnerAnswer> =>
      finalOnBug(async () => {
        const claim = parsePayoutClaim(input);
        if (claimAddress !== undefined) return enquireForClaim(partner, claim, quote, claimAddress);
        return answerToEnquiry(await partner.enquire(claim.claimId), claim, quote);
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
  /** Needed to reverse a claim on chain. */
  readonly chainClaims?: ChainClaims;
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

export function createReversalActivities(deps: ReversalActivityDeps) {
  const { ledger, currentScopeFor } = deps;
  return {
    ...createChainActivities(deps),

    /**
     * Books the reversal. The current scope is resolved on every attempt, because the period can
     * close while the workflow waits. Refusals are answers, not errors, stripped to their kind so
     * the workflow decides whether to wait (payout not booked yet) or stop (a different payout id,
     * a failed payout) without carrying bigint amounts over the boundary.
     */
    reverseClaim: (
      cmd: Omit<ReverseClaimInput, 'currentScope'>,
      claimAddress?: string,
    ): Promise<ReversalOutcome> =>
      finalOnBug(async () => {
        // The refund was awaited at the address: nothing is booked for another claim.
        if (claimAddress !== undefined) assertClaimOfAddress(cmd.claimId, claimAddress);
        const record = await ledger.claimRecord(cmd.claimId);
        if (!record.ok) return { ok: false, refusal: { kind: 'UnknownClaim' } };
        const currentScope = await currentScopeFor(record.value);
        return bookReversal(ledger, { ...cmd, currentScope });
      }),
  };
}

export type ReversalActivities = ReturnType<typeof createReversalActivities>;

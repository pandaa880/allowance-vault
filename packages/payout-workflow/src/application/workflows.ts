// Runs inside the Temporal workflow sandbox: deterministic code only. Imports are this SDK, pure
// domain rules and types; all I/O happens in activities.
import type { AdjustmentReason } from '@allowance-vault/ledger';
import {
  ActivityFailure,
  ApplicationFailure,
  condition,
  defineQuery,
  defineSignal,
  log,
  proxyActivities,
  setHandler,
  sleep,
} from '@temporalio/workflow';
import { isExpired, isRateString, withinBand, type QuoteRef } from '../domain/fx.js';
import {
  NEEDS_ATTENTION,
  alreadyHandled,
  firstMove,
  isStuck,
  nextStep,
  payoutIdOf,
  pollDelayMs,
  resolveTiming,
  reversalDelayMs,
  type PartnerAnswer,
  type PayoutClaim,
  type PayoutResult,
  type PayoutTiming,
  type PayoutView,
} from '../domain/payout.js';
import type {
  ClaimFxState,
  PayoutActivities,
  ReversalActivities,
  ReversalRefusal,
} from './activities.js';
import { createHold, type HoldDecision } from './fx-consent.js';

export interface PayoutWorkflowInput {
  readonly claim: PayoutClaim;
  /** The rate the family confirmed, paise per USDC: the first anchor of the consent band. */
  readonly confirmedRatePaisePerUsdc: string;
  readonly timing?: Partial<PayoutTiming>;
}

export const payoutStatusQuery = defineQuery<PayoutView>('status');

/** A webhook the receiver verified. Only a definite answer can arrive here; it is trusted like a
 * signed partner reply, so a paid event may set `receiptVerified` (S2). */
export interface PartnerEvent {
  readonly kind: 'paid' | 'failed';
  readonly payoutId: string;
}

export const partnerEventSignal = defineSignal<[PartnerEvent]>('partnerEvent');

export interface ReversalWorkflowInput {
  readonly claimId: string;
  readonly payoutId: string;
  readonly reason: AdjustmentReason;
  readonly timing?: Partial<PayoutTiming>;
}

/** Ledger calls retry on infrastructure errors (idempotency keys make that safe). */
const LEDGER_RETRY = { initialInterval: '200ms', maximumInterval: '10s' } as const;

function activitiesFor(timing: PayoutTiming) {
  const ledger = proxyActivities<PayoutActivities>({
    startToCloseTimeout: '30s',
    retry: LEDGER_RETRY,
  });
  // One attempt per partner call: Temporal must never repeat a pay call on its own. A lost attempt
  // (worker crash, timeout) is an unknown outcome, and the workflow asks before paying again. A
  // failed enquiry is just another unknown: the poll loop asks again later.
  const partner = proxyActivities<PayoutActivities>({
    startToCloseTimeout: timing.submitTimeoutMs,
    retry: { maximumAttempts: 1 },
  });
  // A quote moves no money, so a failed or slow request is simply asked again.
  const quoting = proxyActivities<PayoutActivities>({
    startToCloseTimeout: timing.submitTimeoutMs,
    retry: LEDGER_RETRY,
  });
  return {
    ledger,
    requestQuote: quoting.requestQuote,
    submitPayout: partner.submitPayout,
    enquirePayout: partner.enquirePayout,
  };
}

/**
 * Turns a failed partner activity into an `unknown` answer. A non-retryable failure is a bug in the
 * request (see `finalOnBug`), so it is rethrown instead of being polled forever.
 */
async function answerOf(call: () => Promise<PartnerAnswer>): Promise<PartnerAnswer> {
  try {
    return await call();
  } catch (error) {
    if (!(error instanceof ActivityFailure)) throw error;
    if (error.cause instanceof ApplicationFailure && error.cause.nonRetryable) throw error;
    return { kind: 'unknown', reason: `activity failed: ${error.cause?.message ?? error.message}` };
  }
}

const needsAttention = (
  reason: string,
  type: string = NEEDS_ATTENTION.partner,
): ApplicationFailure => ApplicationFailure.nonRetryable(reason, type);

/**
 * One payout per claim (workflow id `payout-<claimId>`, ADR 0011): open → check → reserve → quote →
 * pay → poll until the partner answers → settle (paid) or release (failed). A quote outside the
 * family's band holds the claim until it is re-confirmed, declined or expires (ADR 0014).
 *
 * Exactly-once comes from three layers: the workflow id (a second start is rejected), the partner
 * key and reference (a repeated pay call finds the first payout), and the ledger's L1 guard (a
 * second payout's settle is refused). Slice 1 stops at an unverified `paid`; `settled` needs
 * reconciliation (slice 2).
 */
export async function payoutWorkflow(input: PayoutWorkflowInput): Promise<PayoutResult> {
  const resolved = resolveTiming(input.timing);
  if (!resolved.ok) throw needsAttention(resolved.reason, NEEDS_ATTENTION.input);
  const { claim, confirmedRatePaisePerUsdc: confirmedRate } = input;
  if (!isRateString(confirmedRate)) {
    throw needsAttention('confirmed rate must be an integer string', NEEDS_ATTENTION.input);
  }
  const run = startRun(claim, resolved.timing);

  await run.ledger.openClaim(claim);
  const before = await run.ledger.claimStatus(claim.claimId);
  // A claim left `fx_hold` by an earlier run has no one waiting on it: a human decides.
  if (alreadyHandled(before) || before.state === 'fx_hold') {
    throw needsAttention(`claim is already ${before.state}`, NEEDS_ATTENTION.claim);
  }
  run.update({ phase: 'reserving' });
  const reserve = await run.ledger.reserveClaim(claim);
  if (reserve === 'refused') {
    await run.ledger.applyClaimEvent(claim.claimId, { type: 'reserve_refused' });
    run.update({ phase: 'done' });
    return { outcome: 'reserve_refused' };
  }
  await run.ledger.applyClaimEvent(claim.claimId, { type: 'reserved' });
  run.useFx(await run.ledger.openFx(claim.claimId, confirmedRate));
  return payUntilAnswered(run, firstMove(before, reserve));
}

type Run = ReturnType<typeof startRun>;

/** The run's activities, timing and query state, plus the small steps the loop is built from. */
function startRun(claim: PayoutClaim, timing: PayoutTiming) {
  const activities = activitiesFor(timing);
  let view: PayoutView = {
    phase: 'opening',
    payCalls: 0,
    payoutId: null,
    unknownSinceMs: null,
    stuck: false,
    shownRatePaisePerUsdc: null,
    holdEndsAtMs: null,
  };
  setHandler(payoutStatusQuery, () => view);
  const hold = createHold();
  let fx: ClaimFxState | null = null;
  let confirmations = 0;
  const currentFx = (): ClaimFxState => {
    if (fx === null) throw new Error('the claim FX state is not loaded');
    return fx;
  };
  let signalled: PartnerEvent | null = null;
  setHandler(partnerEventSignal, (event: PartnerEvent) => {
    signalled = event;
  });
  const update = (patch: Partial<PayoutView>): void => {
    view = { ...view, ...patch };
  };

  return {
    claim,
    timing,
    ledger: activities.ledger,
    update,
    view: (): PayoutView => view,

    useFx(state: ClaimFxState): void {
      fx = state;
    },
    fx: currentFx,
    requestQuote: (): Promise<QuoteRef> => activities.requestQuote(claim),

    async bind(quote: QuoteRef): Promise<void> {
      await activities.ledger.bindQuote(claim.claimId, quote);
      fx = { ...currentFx(), quote };
    },

    /** Holds the claim until the family answers; the TTL runs from the first hold. */
    async askFamily(rate: string): Promise<HoldDecision> {
      const endsAtMs = view.holdEndsAtMs ?? Date.now() + currentFx().terms.holdTtlMs;
      await activities.ledger.applyClaimEvent(claim.claimId, { type: 'fx_hold' });
      update({ phase: 'fx_hold', shownRatePaisePerUsdc: rate, holdEndsAtMs: endsAtMs });
      const decision = await hold.wait(rate, endsAtMs);
      update({ phase: 'reserving', shownRatePaisePerUsdc: null });
      return decision;
    },

    /** Records the accepted rate as the new anchor; the claim goes back to `reserved`. */
    async reanchor(rate: string): Promise<void> {
      confirmations += 1;
      const key = `reconfirm:${claim.claimId}:${confirmations}`;
      await activities.ledger.recordConfirmedRate(claim.claimId, key, rate);
      await activities.ledger.applyClaimEvent(claim.claimId, { type: 'reconfirmed' });
      fx = { ...currentFx(), anchorRatePaisePerUsdc: rate };
    },

    pay(): Promise<PartnerAnswer> {
      const { quote } = currentFx();
      if (quote === null) throw needsAttention('no quote is bound, nothing may be sent');
      update({ phase: 'paying', payCalls: view.payCalls + 1 });
      return answerOf(() => activities.submitPayout(claim, quote));
    },

    enquire: (): Promise<PartnerAnswer> =>
      answerOf(() => activities.enquirePayout(claim, currentFx().quote)),

    hasSignal: (): boolean => signalled !== null,
    peekSignal: (): PartnerEvent | null => signalled,
    consumeSignal: (): PartnerEvent | null => {
      const event = signalled;
      signalled = null;
      return event;
    },

    /** Records `payout_unknown` once, then warns once if it lasts past the stuck limit (OQ-13). */
    async markUnknown(reason: string): Promise<void> {
      let since = view.unknownSinceMs;
      if (since === null) {
        await activities.ledger.applyClaimEvent(claim.claimId, { type: 'submit_unknown' });
        since = Date.now();
        update({ unknownSinceMs: since });
        log.warn('payout outcome unknown, asking the partner', { claimId: claim.claimId, reason });
      }
      update({ phase: 'payout_unknown' });
      if (!view.stuck && isStuck(since, Date.now(), timing.stuckAfterMs)) {
        update({ stuck: true });
        log.warn('payout stuck in payout_unknown', { claimId: claim.claimId, sinceMs: since });
      }
    },
  };
}

/** Ends a held claim with no payout: the reserve goes back to the cap, once. */
async function abandon(run: Run, reason: 'fx_declined' | 'fx_hold_expired'): Promise<PayoutResult> {
  run.update({ phase: 'releasing' });
  await run.ledger.applyClaimEvent(run.claim.claimId, { type: reason });
  await run.ledger.releaseClaim(run.claim);
  run.update({ phase: 'done' });
  return { outcome: reason, payCalls: run.view().payCalls };
}

/** A rate left the band: hold and act on the family's answer. A result means the claim ended. */
async function holdForConsent(run: Run, rate: string): Promise<PayoutResult | null> {
  // With an unknown outcome money may already have moved: never hold or release, stop (ADR 0014).
  if (run.view().unknownSinceMs !== null) {
    throw needsAttention(`rate ${rate} is outside the band and the outcome is unknown`);
  }
  const decision = await run.askFamily(rate);
  if (decision.kind === 'declined') return abandon(run, 'fx_declined');
  if (decision.kind === 'expired') return abandon(run, 'fx_hold_expired');
  await run.reanchor(decision.ratePaisePerUsdc);
  return null;
}

/**
 * Binds a quote that may be sent: inside the band and not expired. Holds the claim while the price
 * is outside the band. Returns null once a quote is bound, or how the claim ended.
 */
async function bindFreshQuote(run: Run): Promise<PayoutResult | null> {
  let stale = 0;
  for (;;) {
    const quote = await run.requestQuote();
    const { anchorRatePaisePerUsdc: anchor, terms } = run.fx();
    if (!withinBand(quote.ratePaisePerUsdc, anchor, terms.bandBps)) {
      const ended = await holdForConsent(run, quote.ratePaisePerUsdc);
      if (ended !== null) return ended;
      continue;
    }
    await run.bind(quote);
    if (!isExpired(quote.expiresAt, Date.now())) return null;
    // Backs off, so a partner whose quotes arrive expired is not asked in a tight loop.
    await sleep(pollDelayMs(run.timing, stale));
    stale += 1;
  }
}

/**
 * Asks or pays first, then loops until the partner gives a definite answer. Never pays again on an
 * unknown; pays again only on a `not_found` past the window (the same quote first) or a definite
 * `quote_expired` (a new one), within the pay-call budget. A verified
 * webhook signal replaces a non-definite poll or pay answer, and wakes the poll wait early.
 */
async function payUntilAnswered(run: Run, first: 'pay' | 'enquire'): Promise<PayoutResult> {
  const { claim, timing } = run;
  if (first === 'pay') {
    const ended = await bindFreshQuote(run);
    if (ended !== null) return ended;
  }
  let answer = first === 'pay' ? await run.pay() : await run.enquire();
  let submittedAtMs = Date.now();
  let polls = 0;
  let payoutSeen = false;
  let receiptVerified = false;

  for (;;) {
    // A signed answer replaces a non-definite one; a definite answer from the partner's own reply is
    // kept (the receiver raises a contradiction instead), and so is `needs_attention`, which only a
    // human may resolve. A paid answer that came from the signal is
    // the only one allowed to mark the receipt verified.
    const signalled = run.peekSignal();
    if (signalled !== null && !isDefinite(answer) && answer.kind !== 'needs_attention') {
      run.consumeSignal();
      answer = { kind: signalled.kind, payoutId: signalled.payoutId };
      receiptVerified = signalled.kind === 'paid';
    }

    const payoutId = payoutIdOf(answer);
    if (payoutId !== null) {
      payoutSeen = true;
      run.update({ payoutId });
    }
    if (answer.kind === 'paid') return settle(run, answer.payoutId, receiptVerified);
    if (answer.kind === 'failed') return release(run, answer.payoutId);

    const step = nextStep(answer, {
      msSinceSubmit: Date.now() - submittedAtMs,
      notFoundWindowMs: timing.notFoundWindowMs,
      payoutSeen,
      payCalls: run.view().payCalls,
      maxPayCalls: timing.maxPayCalls,
    });
    if (step === 'stop') {
      // Funds stay reserved; a human decides. Never guess paid or failed.
      throw needsAttention(
        answer.kind === 'needs_attention'
          ? answer.reason
          : `${answer.kind} after ${run.view().payCalls} pay calls`,
      );
    }

    // `quote_expired` moved nothing, so by itself it leaves the outcome known.
    if (step !== 'requote') {
      await run.markUnknown(answer.kind === 'unknown' ? answer.reason : answer.kind);
    }
    if (step === 'resubmit' || step === 'requote') {
      if (step === 'requote' || run.fx().quote === null) {
        const ended = await bindFreshQuote(run);
        if (ended !== null) return ended;
      }
      // A signal that arrived meanwhile says a payout exists: do not send another.
      if (run.hasSignal()) continue;
      log.warn('paying again with the same reference', { claimId: claim.claimId });
      answer = await run.pay();
      submittedAtMs = Date.now();
      polls = 0;
      receiptVerified = false;
      continue;
    }
    // Sleep until the next poll or a partner signal, whichever comes first.
    await condition(() => run.hasSignal(), pollDelayMs(timing, polls));
    polls += 1;
    const event = run.consumeSignal();
    if (event !== null) {
      answer = { kind: event.kind, payoutId: event.payoutId };
      receiptVerified = event.kind === 'paid';
      continue;
    }
    answer = await run.enquire();
    receiptVerified = false;
  }
}

const isDefinite = (answer: PartnerAnswer): boolean =>
  answer.kind === 'paid' || answer.kind === 'failed';

async function settle(run: Run, payoutId: string, receiptVerified: boolean): Promise<PayoutResult> {
  run.update({ phase: 'settling' });
  await run.ledger.applyClaimEvent(run.claim.claimId, {
    type: 'partner_paid',
    // A poll or a pay-call answer is not signed; only a verified webhook may set this (S2).
    receiptVerified,
  });
  await run.ledger.settleClaim(run.claim, payoutId);
  run.update({ phase: 'done' });
  return { outcome: 'paid', payoutId, payCalls: run.view().payCalls };
}

async function release(run: Run, payoutId: string): Promise<PayoutResult> {
  run.update({ phase: 'releasing' });
  await run.ledger.applyClaimEvent(run.claim.claimId, { type: 'partner_failed' });
  await run.ledger.releaseClaim(run.claim);
  run.update({ phase: 'done' });
  return { outcome: 'failed', payoutId, payCalls: run.view().payCalls };
}

/** Reversal booking (ADR 0011): re-open the funds and book the refund, once, idempotently. */
const REVERSAL_RETRY_STATES: ReadonlySet<string> = new Set([
  'requested',
  'reserved',
  'payout_unknown',
  'fx_hold',
]);

/**
 * True when the payout is simply not booked yet. `paid` with nothing released is the gap between
 * the payout workflow recording the answer and posting the settle. Any other state with nothing
 * released (a second payout id on a reversed claim) can never succeed.
 */
function notBookedYet(refusal: ReversalRefusal): boolean {
  if (refusal.kind === 'IllegalTransition') return REVERSAL_RETRY_STATES.has(refusal.from);
  return refusal.kind === 'ClaimNotReleased' && refusal.from === 'paid';
}

export async function reversalWorkflow(input: ReversalWorkflowInput): Promise<void> {
  const resolved = resolveTiming(input.timing);
  if (!resolved.ok) throw needsAttention(resolved.reason, NEEDS_ATTENTION.input);
  const { claimId, payoutId, reason } = input;

  const activities = proxyActivities<ReversalActivities>({
    startToCloseTimeout: '30s',
    retry: LEDGER_RETRY,
  });

  // The receiver already answered 2xx, so the partner will not resend: giving up on time would lose
  // the refund. Past the window it warns once and keeps waiting.
  const alertAt = Date.now() + resolved.timing.notFoundWindowMs;
  let alerted = false;
  for (let attempt = 0; ; attempt += 1) {
    const outcome = await activities.reverseClaim({
      claimId,
      partnerPayoutId: payoutId,
      adjustmentReason: reason,
    });
    if (outcome.ok) return;

    // Anything but "not booked yet" (a different payout id, a failed payout) can never succeed.
    if (!notBookedYet(outcome.refusal)) {
      log.warn('reversal refused', { claimId, payoutId });
      throw needsAttention(`reversal refused for ${claimId}`, NEEDS_ATTENTION.reversal);
    }
    if (!alerted && Date.now() >= alertAt) {
      alerted = true;
      log.warn('reversal still waiting for the payout to be booked', { claimId, payoutId });
    }
    await sleep(reversalDelayMs(resolved.timing, attempt));
  }
}

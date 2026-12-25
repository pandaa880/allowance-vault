// Runs inside the Temporal workflow sandbox: deterministic code only. Imports are this SDK, pure
// domain rules and types; all I/O happens in activities.
import type { AdjustmentReason } from '@allowance-vault/ledger';
import {
  ActivityFailure,
  allHandlersFinished,
  ApplicationFailure,
  CancellationScope,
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
  CLAIM_ADDRESS_PATTERN,
  NEEDS_ATTENTION,
  alreadyHandled,
  endedUncaptured,
  endingDelayMs,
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
import { isFinalFailure, watchChain } from './chain-watch.js';
import { createHold, type EndingWatch, type HoldDecision } from './fx-consent.js';

export interface PayoutWorkflowInput {
  readonly claim: PayoutClaim;
  /** The rate the family confirmed, paise per USDC: the first anchor of the consent band. */
  readonly confirmedRatePaisePerUsdc: string;
  readonly timing?: Partial<PayoutTiming>;
  /** Set for a claim that lives on chain (ADR 0018). Without it nothing here reads the chain. */
  readonly chain?: {
    readonly claimAddress: string;
    /** The allowance's cap: what the period is funded up to before the reserve. */
    readonly periodCap: string;
  };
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
  /** Set for a claim that lives on chain: it is booked only after the refund shows there. */
  readonly chain?: { readonly claimAddress: string };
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
    raiseFunding: ledger.raiseFunding,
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
    if (isFinalFailure(error)) throw error;
    return { kind: 'unknown', reason: `activity failed: ${error.cause?.message ?? error.message}` };
  }
}

const needsAttention = (
  reason: string,
  type: string = NEEDS_ATTENTION.partner,
): ApplicationFailure => ApplicationFailure.nonRetryable(reason, type);

function assertClaimAddress(claimAddress: string | undefined): void {
  if (claimAddress !== undefined && !CLAIM_ADDRESS_PATTERN.test(claimAddress)) {
    throw needsAttention('claim address is not an address', NEEDS_ATTENTION.input);
  }
}

/**
 * One payout per claim (workflow id `payout-<claimId>`, ADR 0011): open → check → reserve → quote →
 * pay → poll until the partner answers → settle (paid) or release (failed). A quote outside the
 * family's band holds the claim until it is re-confirmed, declined or expires (ADR 0014).
 *
 * Exactly-once comes from three layers: the workflow id (a second start is rejected), the partner
 * key and reference (a repeated pay call finds the first payout), and the ledger's L1 guard (a
 * second payout's settle is refused). Slice 1 stops at an unverified `paid`; `settled` needs
 * reconciliation (slice 2).
 *
 * With `chain` (ADR 0018) the period is funded up to the cap first, the partner knows the claim by
 * its address, and the reserve goes back only after the chain shows how the claim ended.
 */
export async function payoutWorkflow(input: PayoutWorkflowInput): Promise<PayoutResult> {
  const resolved = resolveTiming(input.timing);
  if (!resolved.ok) throw needsAttention(resolved.reason, NEEDS_ATTENTION.input);
  const { claim, confirmedRatePaisePerUsdc: confirmedRate } = input;
  // Checked before the reserve: only a USDC claim can be quoted into INR.
  if (claim.currency !== 'USDC') {
    throw needsAttention(`claim currency must be USDC`, NEEDS_ATTENTION.input);
  }
  if (!isRateString(confirmedRate)) {
    throw needsAttention('confirmed rate must be an integer string', NEEDS_ATTENTION.input);
  }
  const { chain } = input;
  assertClaimAddress(chain?.claimAddress);
  const run = startRun(claim, resolved.timing, chain?.claimAddress);

  // Passed on only in chain mode, so that other runs schedule exactly what they always did.
  await run.ledger.openClaim(claim, ...(chain ? [chain] : []));
  const before = await run.ledger.claimStatus(claim.claimId);
  // A claim left `fx_hold` by an earlier run has no one waiting on it: a human decides.
  if (alreadyHandled(before) || before.state === 'fx_hold') {
    throw needsAttention(`claim is already ${before.state}`, NEEDS_ATTENTION.claim);
  }
  run.update({ phase: 'reserving' });
  if (chain) await run.raiseFunding(claim, chain.claimAddress, chain.periodCap);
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

/**
 * What the partner's webhooks said. Nothing is overwritten: a signed `paid` stays for the whole
 * run, and a `failed` or another payout id next to it is a contradiction.
 */
function watchPartnerSignals() {
  let paidId: string | null = null;
  let failedId: string | null = null;
  let contradiction: string | null = null;
  let unread = false;
  setHandler(partnerEventSignal, ({ kind, payoutId }: PartnerEvent) => {
    unread = true;
    const otherPaid = kind === 'paid' && paidId !== null && paidId !== payoutId;
    const bothKinds = kind === 'paid' ? failedId !== null : paidId !== null;
    if (otherPaid || bothKinds) {
      contradiction ??= `webhooks contradict each other: ${kind} for payout ${payoutId}`;
    }
    if (kind === 'paid') paidId ??= payoutId;
    else failedId ??= payoutId;
  });
  return {
    paidId: (): string | null => paidId,
    hasUnread: (): boolean => unread,
    /** True if anything arrived since the last call; the failed payout id is handed out once. */
    read(): { readonly news: boolean; readonly failedId: string | null } {
      const read = { news: unread, failedId: unread ? failedId : null };
      unread = false;
      return read;
    },
    assertConsistent(): void {
      if (contradiction !== null) throw needsAttention(contradiction);
    },
  };
}

/** The run's activities, timing and query state, plus the small steps the loop is built from. */
function startRun(claim: PayoutClaim, timing: PayoutTiming, claimAddress?: string) {
  const activities = activitiesFor(timing);
  const chainEnding = claimAddress === undefined ? null : watchChain(claimAddress, timing);
  // Passed on only in chain mode, so that other runs schedule exactly what they always did.
  const reference: [string?] = claimAddress === undefined ? [] : [claimAddress];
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
  const signals = watchPartnerSignals();
  const update = (patch: Partial<PayoutView>): void => {
    view = { ...view, ...patch };
  };
  const reportedPaid = (): boolean => signals.paidId() !== null;
  /** A signed `paid` wins: then the claim counts as not ended and the pay loop goes on. */
  const hasEndedUncaptured = async (): Promise<boolean> => {
    if (chainEnding === null) return false;
    if (reportedPaid()) return false;
    const ending = await chainEnding();
    // It may have arrived meanwhile.
    return !reportedPaid() && endedUncaptured(ending);
  };
  const holdWatch: EndingWatch | null =
    chainEnding === null
      ? null
      : { pollMs: (polls) => pollDelayMs(timing, polls), ended: hasEndedUncaptured };

  return {
    claim,
    timing,
    ledger: activities.ledger,
    raiseFunding: activities.raiseFunding,
    onChain: chainEnding !== null,
    hasEndedUncaptured,
    update,
    view: (): PayoutView => view,

    useFx(state: ClaimFxState): void {
      fx = state;
      confirmations = state.confirmations;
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
      const decision = await hold.wait(rate, endsAtMs, reportedPaid, holdWatch);
      update({ phase: 'reserving', shownRatePaisePerUsdc: null });
      return decision;
    },

    /** Records the accepted rate as the new anchor; the claim goes back to `reserved`. */
    async reanchor(rate: string): Promise<void> {
      confirmations += 1;
      const key = `reconfirm:${claim.claimId}:${confirmations}`;
      try {
        await activities.ledger.recordConfirmedRate(claim.claimId, key, rate);
        await activities.ledger.applyClaimEvent(claim.claimId, { type: 'reconfirmed' });
      } catch (error) {
        hold.finishRecording('the confirmed rate could not be recorded');
        // The caller must hear it from the Update before the workflow fails.
        await condition(allHandlersFinished);
        throw error;
      }
      fx = { ...currentFx(), anchorRatePaisePerUsdc: rate };
      hold.finishRecording(null);
    },

    pay(): Promise<PartnerAnswer> {
      const { quote } = currentFx();
      if (quote === null) throw needsAttention('no quote is bound, nothing may be sent');
      update({ phase: 'paying', payCalls: view.payCalls + 1 });
      return answerOf(() => activities.submitPayout(claim, quote, ...reference));
    },

    enquire: (): Promise<PartnerAnswer> =>
      answerOf(() => activities.enquirePayout(claim, currentFx().quote, ...reference)),

    signals,

    /**
     * Chain mode: waits until the chain shows any ending, or a signed `paid` arrives (the caller
     * then stops). Returns at once otherwise.
     */
    async awaitChainEnding(): Promise<void> {
      if (chainEnding === null) return;
      update({ phase: 'awaiting_chain', stuck: false });
      const sinceMs = Date.now();
      for (let polls = 0; !reportedPaid(); polls += 1) {
        if ((await chainEnding()) !== null) break;
        const waitedMs = Date.now() - sinceMs;
        if (!view.stuck && waitedMs >= timing.endingLateMs) {
          update({ stuck: true });
          // The partner may be keeping the USDC of a payout that failed.
          log.warn('the claim has not ended on chain', { claimId: claim.claimId, sinceMs });
        }
        await condition(reportedPaid, endingDelayMs(timing, polls, waitedMs));
      }
      update({ phase: 'releasing' });
    },

    /** When a hold limits the wait; never once money may have moved. */
    holdDeadline: (): number =>
      view.unknownSinceMs === null ? (view.holdEndsAtMs ?? Infinity) : Infinity,

    /** Marks and warns once when a claim has waited past the stuck limit for a usable quote. */
    checkQuoteStuck(sinceMs: number): void {
      if (view.stuck || !isStuck(sinceMs, Date.now(), timing.stuckAfterMs)) return;
      update({ stuck: true });
      log.warn('no usable quote for the claim', { claimId: claim.claimId, sinceMs });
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

/** A reserve is never released past a signed `paid`. */
function assertNotReportedPaid(run: Run): void {
  const paidId = run.signals.paidId();
  if (paidId !== null) {
    throw needsAttention(`webhook says payout ${paidId} is paid: the reserve is not released`);
  }
}

/**
 * Records why no payout follows, then gives the reserve back to the cap, once. A claim on chain
 * keeps its reserve until the chain shows an ending; `ended` says that it already did.
 */
async function returnReserve(
  run: Run,
  type: 'partner_failed' | 'fx_declined' | 'fx_hold_expired',
  ended = false,
): Promise<void> {
  run.update({ phase: 'releasing' });
  assertNotReportedPaid(run);
  await run.ledger.applyClaimEvent(run.claim.claimId, { type });
  if (!ended) await run.awaitChainEnding();
  assertNotReportedPaid(run);
  await run.ledger.releaseClaim(run.claim);
  run.update({ phase: 'done' });
}

/** Ends a held claim with no payout. */
async function abandon(run: Run, reason: 'fx_declined' | 'fx_hold_expired'): Promise<PayoutResult> {
  await returnReserve(run, reason);
  return { outcome: reason, payCalls: run.view().payCalls };
}

/**
 * The claim was rejected, cancelled or expired on chain: nothing was captured, so no INR was or
 * will be paid, whatever the partner last said. A held claim can only leave `fx_hold` as expired.
 */
async function endOnChain(
  run: Run,
  type: 'partner_failed' | 'fx_hold_expired' = 'partner_failed',
): Promise<PayoutResult> {
  await returnReserve(run, type, true);
  // A `reconfirm` that was under way still gets its answer.
  await condition(allHandlersFinished);
  return { outcome: 'ended_on_chain', payCalls: run.view().payCalls };
}

/** A rate left the band: hold and act on the family's answer. A result means the claim ended. */
async function holdForConsent(run: Run, rate: string): Promise<PayoutResult | null> {
  // With an unknown outcome money may already have moved: never hold or release, stop (ADR 0014).
  if (run.view().unknownSinceMs !== null) {
    throw needsAttention(`rate ${rate} is outside the band and the outcome is unknown`);
  }
  const decision = await run.askFamily(rate);
  if (decision.kind === 'signed_paid') {
    // Nothing that could be paid is outstanding while held. Ask, for the human's sake, and stop.
    const answer = await run.enquire();
    await condition(allHandlersFinished);
    throw needsAttention(
      `payout ${run.signals.paidId()} signed paid while held, partner says ${answer.kind}`,
    );
  }
  if (decision.kind === 'ended_on_chain') return endOnChain(run, 'fx_hold_expired');
  if (decision.kind === 'declined') return abandon(run, 'fx_declined');
  if (decision.kind === 'expired') return abandon(run, 'fx_hold_expired');
  await run.reanchor(decision.ratePaisePerUsdc);
  // The answer may have come after the claim ended.
  return (await run.hasEndedUncaptured()) ? endOnChain(run) : null;
}

/** Why a wait for a quote ended: what was waited for, a webhook, the hold's or the claim's end. */
type Waited = 'ready' | 'signalled' | 'hold_over' | 'ended';

interface QuoteWait {
  readonly sinceMs: number;
  /** A pay call may have been sent: a webhook ends the wait before another quote is bound. */
  readonly replacing: boolean;
}

/** Waits until `ready()` or `untilMs`, marking the claim stuck on the way. */
async function waitForQuote(
  run: Run,
  wait: QuoteWait,
  ready: () => boolean,
  untilMs = Infinity,
): Promise<Waited> {
  const signalled = (): boolean =>
    run.signals.paidId() !== null || (wait.replacing && run.signals.hasUnread());
  // Chain mode: a quote that never comes must not hide that the claim is over.
  let polls = 0;
  const nextCheck = (): number =>
    run.onChain ? Date.now() + pollDelayMs(run.timing, polls) : Infinity;
  let checkAtMs = nextCheck();
  for (;;) {
    if (signalled()) return 'signalled';
    const holdEndsAtMs = run.holdDeadline();
    if (Date.now() >= holdEndsAtMs) return 'hold_over';
    run.checkQuoteStuck(wait.sinceMs);
    if (ready() || Date.now() >= untilMs) return 'ready';
    if (Date.now() >= checkAtMs) {
      if (await run.hasEndedUncaptured()) return 'ended';
      polls += 1;
      checkAtMs = nextCheck();
      continue;
    }
    const stuckAtMs = run.view().stuck ? Infinity : wait.sinceMs + run.timing.stuckAfterMs;
    const wakeAtMs = Math.min(untilMs, holdEndsAtMs, stuckAtMs, checkAtMs);
    const woken = (): boolean => ready() || signalled();
    if (wakeAtMs === Infinity) await condition(woken);
    else await condition(woken, Math.max(wakeAtMs - Date.now(), 1));
  }
}

/** A quote from the partner, or why the wait for it ended. The request is cancelled then. */
async function awaitQuote(run: Run, wait: QuoteWait): Promise<QuoteRef | Exclude<Waited, 'ready'>> {
  // Checked before the request is scheduled: none is sent for a hold that has ended.
  if (Date.now() >= run.holdDeadline()) return 'hold_over';
  let reply: { readonly quote: QuoteRef } | { readonly error: unknown } | undefined;
  const scope = new CancellationScope();
  const request = scope
    .run(() => run.requestQuote())
    .then(
      (quote) => {
        reply = { quote };
      },
      (error: unknown) => {
        reply = { error };
      },
    );
  const waited = await waitForQuote(run, wait, () => reply !== undefined);
  if (waited !== 'ready') {
    scope.cancel();
    await request;
    return waited;
  }
  if (reply === undefined || 'error' in reply) throw reply?.error;
  return reply.quote;
}

/** The hold ran out while the claim was waiting to be quoted again: it ends as expired. */
async function expireHold(run: Run): Promise<PayoutResult> {
  await run.ledger.applyClaimEvent(run.claim.claimId, { type: 'fx_hold' });
  return abandon(run, 'fx_hold_expired');
}

/**
 * Binds a quote that may be sent: inside the band and not expired. Holds the claim while the price
 * is outside the band. Returns how the claim ended, or null once a quote is bound (or, when
 * replacing one, once a webhook arrived: nothing is bound then).
 */
async function bindFreshQuote(run: Run, replacing: boolean): Promise<PayoutResult | null> {
  let wait: QuoteWait = { sinceMs: Date.now(), replacing };
  let stale = 0;
  for (;;) {
    const quote = await awaitQuote(run, wait);
    if (quote === 'signalled') return null;
    if (quote === 'hold_over') return expireHold(run);
    if (quote === 'ended') return endOnChain(run);
    const { anchorRatePaisePerUsdc: anchor, terms } = run.fx();
    if (!withinBand(quote.ratePaisePerUsdc, anchor, terms.bandBps)) {
      const ended = await holdForConsent(run, quote.ratePaisePerUsdc);
      if (ended !== null) return ended;
      // Time spent held was not spent waiting for a quote.
      wait = { sinceMs: Date.now(), replacing };
      continue;
    }
    await run.bind(quote);
    if (!isExpired(quote.expiresAt, Date.now())) return null;
    // Backs off, so a partner whose quotes arrive expired is not asked in a tight loop.
    const retryAtMs = Date.now() + pollDelayMs(run.timing, stale);
    const waited = await waitForQuote(run, wait, () => false, retryAtMs);
    if (waited === 'signalled') return null;
    if (waited === 'hold_over') return expireHold(run);
    if (waited === 'ended') return endOnChain(run);
    stale += 1;
  }
}

/**
 * Asks or pays first, then loops until the partner gives a definite answer. Never pays again on an
 * unknown; pays again only on a `not_found` past the window (the same quote first) or a definite
 * `quote_expired` (a new one), within the pay-call budget. A webhook signal wakes the poll wait
 * early: `failed` replaces a non-definite answer, `paid` only makes the workflow enquire.
 */
async function payUntilAnswered(run: Run, first: 'pay' | 'enquire'): Promise<PayoutResult> {
  const { claim, timing } = run;
  if (first === 'pay') {
    const ended = await bindFreshQuote(run, false);
    if (ended !== null) return ended;
  }
  // A payout already reported paid is never paid again.
  const payNow = first === 'pay' && run.signals.paidId() === null;
  let answer = payNow ? await run.pay() : await run.enquire();
  let submittedAtMs = Date.now();
  let polls = 0;
  let payoutSeen = false;

  for (;;) {
    // A definite answer from the partner's own reply is kept, and so is `needs_attention`, which
    // only a human may resolve.
    const { news, failedId } = run.signals.read();
    const open = !isDefinite(answer) && answer.kind !== 'needs_attention';
    if (news && open && run.signals.paidId() !== null) {
      // A wake-up, not proof: the webhook carries no quote, so ask the partner and check that.
      answer = await run.enquire();
    } else if (failedId !== null && open) {
      answer = { kind: 'failed', payoutId: failedId };
    }
    // Read after the enquiry: more may have arrived while it was in flight.
    run.signals.assertConsistent();
    const signedPayoutId = run.signals.paidId();
    // A signed payout exists, so an answer that would pay again only means "not visible yet".
    if (
      signedPayoutId !== null &&
      (answer.kind === 'not_found' || answer.kind === 'quote_expired')
    ) {
      answer = { kind: 'pending', payoutId: signedPayoutId };
    }

    const payoutId = payoutIdOf(answer);
    if (payoutId !== null) {
      payoutSeen = true;
      run.update({ payoutId });
    }
    if (answer.kind === 'paid') return settleChecked(run, answer.payoutId, signedPayoutId);
    if (answer.kind === 'failed') {
      if (signedPayoutId !== null) {
        throw needsAttention(`payout ${answer.payoutId} failed after a signed paid webhook`);
      }
      return release(run, answer.payoutId);
    }

    // Between tries: a claim that ended with nothing captured will never be paid.
    if (run.onChain && answer.kind !== 'needs_attention') {
      const ended = await run.hasEndedUncaptured();
      // What arrived while the chain was read is taken first.
      if (run.signals.hasUnread()) continue;
      if (ended) return endOnChain(run);
    }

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
      // Only a definite `quote_expired` allows another quote; without one nothing was ever bound.
      if (step === 'resubmit' && run.fx().quote === null) {
        throw needsAttention('the outcome is unknown and no quote is bound, nothing may be sent');
      }
      if (step === 'requote') {
        const ended = await bindFreshQuote(run, true);
        if (ended !== null) return ended;
      }
      // A signal that arrived meanwhile says a payout exists: do not send another.
      if (run.signals.hasUnread()) continue;
      log.warn('paying again with the same reference', { claimId: claim.claimId });
      answer = await run.pay();
      submittedAtMs = Date.now();
      polls = 0;
      continue;
    }
    // Sleep until the next poll or a partner signal, whichever comes first.
    await condition(() => run.signals.hasUnread(), pollDelayMs(timing, polls));
    polls += 1;
    if (run.signals.hasUnread()) continue;
    answer = await run.enquire();
  }
}

const isDefinite = (answer: PartnerAnswer): boolean =>
  answer.kind === 'paid' || answer.kind === 'failed';

/** Settles a paid answer only if it spent a bound quote and is the payout a webhook named. */
function settleChecked(
  run: Run,
  payoutId: string,
  signedPayoutId: string | null,
): Promise<PayoutResult> {
  if (run.fx().quote === null) {
    throw needsAttention(`payout ${payoutId} is paid but no quote was bound`);
  }
  if (signedPayoutId !== null && signedPayoutId !== payoutId) {
    throw needsAttention(`webhook names payout ${signedPayoutId}, the partner ${payoutId}`);
  }
  return settle(run, payoutId, signedPayoutId !== null);
}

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
  await returnReserve(run, 'partner_failed');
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

/**
 * A claim on chain is re-opened only once its USDC went back. The partner's word alone is not
 * enough, and the webhook is not sent again, so this waits as long as it takes.
 */
async function awaitRefund(
  { claimId, payoutId }: ReversalWorkflowInput,
  claimAddress: string,
  timing: PayoutTiming,
): Promise<void> {
  // The id goes along, so that a wrong pair fails at the first look, not after the refund.
  const chainEnding = watchChain(claimAddress, timing, claimId);
  const alertAt = Date.now() + timing.notFoundWindowMs;
  let alerted = false;
  for (let attempt = 0; (await chainEnding()) !== 'refunded'; attempt += 1) {
    if (!alerted && Date.now() >= alertAt) {
      alerted = true;
      log.warn('reversal still waiting for the refund on chain', { claimId, payoutId });
    }
    await sleep(reversalDelayMs(timing, attempt));
  }
}

export async function reversalWorkflow(input: ReversalWorkflowInput): Promise<void> {
  const resolved = resolveTiming(input.timing);
  if (!resolved.ok) throw needsAttention(resolved.reason, NEEDS_ATTENTION.input);
  const { claimId, payoutId, reason, chain } = input;
  assertClaimAddress(chain?.claimAddress);
  if (chain) await awaitRefund(input, chain.claimAddress, resolved.timing);

  const activities = proxyActivities<ReversalActivities>({
    startToCloseTimeout: '30s',
    retry: LEDGER_RETRY,
  });

  // The receiver already answered 2xx, so the partner will not resend: giving up on time would lose
  // the refund. Past the window it warns once and keeps waiting.
  const alertAt = Date.now() + resolved.timing.notFoundWindowMs;
  let alerted = false;
  const reference: [string?] = chain ? [chain.claimAddress] : [];
  for (let attempt = 0; ; attempt += 1) {
    const outcome = await activities.reverseClaim(
      { claimId, partnerPayoutId: payoutId, adjustmentReason: reason },
      ...reference,
    );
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

// Runs inside the Temporal workflow sandbox: deterministic code only. Imports are this SDK, pure
// domain rules and types; all I/O happens in activities.
import {
  ActivityFailure,
  ApplicationFailure,
  defineQuery,
  log,
  proxyActivities,
  setHandler,
  sleep,
} from '@temporalio/workflow';
import {
  NEEDS_ATTENTION,
  alreadyHandled,
  firstMove,
  isStuck,
  nextStep,
  payoutIdOf,
  pollDelayMs,
  resolveTiming,
  type PartnerAnswer,
  type PayoutClaim,
  type PayoutResult,
  type PayoutTiming,
  type PayoutView,
} from '../domain/payout.js';
import type { PayoutActivities } from './activities.js';

export interface PayoutWorkflowInput {
  readonly claim: PayoutClaim;
  readonly timing?: Partial<PayoutTiming>;
}

export const payoutStatusQuery = defineQuery<PayoutView>('status');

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
  return { ledger, submitPayout: partner.submitPayout, enquirePayout: partner.enquirePayout };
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
 * One payout per claim (workflow id `payout-<claimId>`, ADR 0011): open → check → reserve → pay →
 * poll until the partner answers → settle (paid) or release (failed).
 *
 * Exactly-once comes from three layers: the workflow id (a second start is rejected), the partner
 * key and reference (a repeated pay call finds the first payout), and the ledger's L1 guard (a
 * second payout's settle is refused). Slice 1 stops at an unverified `paid`; `settled` needs
 * reconciliation (slice 2).
 */
export async function payoutWorkflow(input: PayoutWorkflowInput): Promise<PayoutResult> {
  const resolved = resolveTiming(input.timing);
  if (!resolved.ok) throw needsAttention(resolved.reason, NEEDS_ATTENTION.input);
  const { claim } = input;
  const run = startRun(claim, resolved.timing);

  await run.ledger.openClaim(claim);
  const before = await run.ledger.claimStatus(claim.claimId);
  if (alreadyHandled(before)) {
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
  };
  setHandler(payoutStatusQuery, () => view);
  const update = (patch: Partial<PayoutView>): void => {
    view = { ...view, ...patch };
  };

  return {
    claim,
    timing,
    ledger: activities.ledger,
    update,
    view: (): PayoutView => view,

    pay(): Promise<PartnerAnswer> {
      update({ phase: 'paying', payCalls: view.payCalls + 1 });
      return answerOf(() => activities.submitPayout(claim));
    },

    enquire: (): Promise<PartnerAnswer> => answerOf(() => activities.enquirePayout(claim)),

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

/**
 * Asks or pays first, then loops until the partner gives a definite answer. Never pays again on an
 * unknown; pays again only on a `not_found` past the window, within the pay-call budget.
 */
async function payUntilAnswered(run: Run, first: 'pay' | 'enquire'): Promise<PayoutResult> {
  const { claim, timing } = run;
  let answer = first === 'pay' ? await run.pay() : await run.enquire();
  let submittedAtMs = Date.now();
  let polls = 0;
  let payoutSeen = false;

  for (;;) {
    const payoutId = payoutIdOf(answer);
    if (payoutId !== null) {
      payoutSeen = true;
      run.update({ payoutId });
    }
    if (answer.kind === 'paid') return settle(run, answer.payoutId);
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
          : `no payout found after ${run.view().payCalls} pay calls`,
      );
    }

    await run.markUnknown(answer.kind === 'unknown' ? answer.reason : answer.kind);
    if (step === 'resubmit') {
      log.warn('not found after the window, paying again with the same reference', {
        claimId: claim.claimId,
      });
      answer = await run.pay();
      submittedAtMs = Date.now();
      polls = 0;
      continue;
    }
    await sleep(pollDelayMs(timing, polls));
    polls += 1;
    answer = await run.enquire();
  }
}

async function settle(run: Run, payoutId: string): Promise<PayoutResult> {
  run.update({ phase: 'settling' });
  await run.ledger.applyClaimEvent(run.claim.claimId, {
    type: 'partner_paid',
    // A poll or a pay-call answer is not signed; only a verified webhook may set this (S2).
    receiptVerified: false,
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

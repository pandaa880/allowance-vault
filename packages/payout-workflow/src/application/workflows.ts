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
  DEFAULT_TIMING,
  NEEDS_ATTENTION,
  isStuck,
  nextStep,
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
  // One attempt per pay call: Temporal must never repeat it on its own. A lost attempt (worker
  // crash, timeout) is an unknown outcome, and the workflow asks the partner before paying again.
  const pay = proxyActivities<PayoutActivities>({
    startToCloseTimeout: timing.submitTimeoutMs,
    retry: { maximumAttempts: 1 },
  });
  // An enquiry that fails is just another unknown: the poll loop asks again later.
  const ask = proxyActivities<PayoutActivities>({
    startToCloseTimeout: timing.submitTimeoutMs,
    retry: { maximumAttempts: 1 },
  });
  return { ledger, submitPayout: pay.submitPayout, enquirePayout: ask.enquirePayout };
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

/**
 * One payout per claim (workflow id `payout-<claimId>`, ADR 0011): open → reserve → pay → poll
 * until the partner answers → settle (paid) or release (failed).
 *
 * Exactly-once comes from three layers: the workflow id (a second start is rejected), the partner
 * key and reference (a repeated pay call finds the first payout), and the ledger's L1 guard (a
 * second payout's settle is refused). Slice 1 stops at an unverified `paid`; `settled` needs
 * reconciliation (slice 2).
 */
export async function payoutWorkflow(input: PayoutWorkflowInput): Promise<PayoutResult> {
  const { claim } = input;
  const timing: PayoutTiming = { ...DEFAULT_TIMING, ...input.timing };
  const { ledger, submitPayout, enquirePayout } = activitiesFor(timing);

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

  await ledger.openClaim(claim);
  update({ phase: 'reserving' });
  if ((await ledger.reserveClaim(claim)) === 'refused') {
    await ledger.applyClaimEvent(claim.claimId, { type: 'reserve_refused' });
    update({ phase: 'done' });
    return { outcome: 'reserve_refused' };
  }
  await ledger.applyClaimEvent(claim.claimId, { type: 'reserved' });

  const pay = async (): Promise<PartnerAnswer> => {
    update({ phase: 'paying', payCalls: view.payCalls + 1 });
    return answerOf(() => submitPayout(claim));
  };

  /** Records `payout_unknown` once, then warns once if it lasts past the stuck limit (OQ-13). */
  const markUnknown = async (reason: string): Promise<void> => {
    if (view.unknownSinceMs === null) {
      await ledger.applyClaimEvent(claim.claimId, { type: 'submit_unknown' });
      update({ unknownSinceMs: Date.now() });
      log.warn('payout outcome unknown, asking the partner', { claimId: claim.claimId, reason });
    }
    update({ phase: 'payout_unknown' });
    const since = view.unknownSinceMs ?? Date.now();
    if (!view.stuck && isStuck(since, Date.now(), timing.stuckAfterMs)) {
      update({ stuck: true });
      log.warn('payout stuck in payout_unknown', { claimId: claim.claimId, sinceMs: since });
    }
  };

  let answer = await pay();
  let submittedAtMs = Date.now();
  for (;;) {
    const step = nextStep(answer, Date.now() - submittedAtMs, timing.notFoundWindowMs);
    if (answer.kind === 'paid' && step === 'settle') {
      update({ phase: 'settling', payoutId: answer.payoutId });
      await ledger.applyClaimEvent(claim.claimId, {
        type: 'partner_paid',
        // A poll or a pay-call answer is not signed; only a verified webhook may set this (S2).
        receiptVerified: false,
      });
      await ledger.settleClaim(claim, answer.payoutId);
      update({ phase: 'done' });
      return { outcome: 'paid', payoutId: answer.payoutId, payCalls: view.payCalls };
    }
    if (answer.kind === 'failed' && step === 'release') {
      update({ phase: 'releasing', payoutId: answer.payoutId });
      await ledger.applyClaimEvent(claim.claimId, { type: 'partner_failed' });
      await ledger.releaseClaim(claim);
      update({ phase: 'done' });
      return { outcome: 'failed', payoutId: answer.payoutId, payCalls: view.payCalls };
    }
    if (answer.kind === 'needs_attention') {
      // Funds stay reserved; a human decides. Never guess paid or failed.
      throw ApplicationFailure.nonRetryable(answer.reason, NEEDS_ATTENTION.partner);
    }

    await markUnknown(answer.kind === 'unknown' ? answer.reason : answer.kind);
    if (step === 'resubmit') {
      log.warn('not found after the window, paying again with the same reference', {
        claimId: claim.claimId,
      });
      answer = await pay();
      submittedAtMs = Date.now();
      continue;
    }
    await sleep(timing.pollIntervalMs);
    answer = await answerOf(() => enquirePayout(claim));
  }
}

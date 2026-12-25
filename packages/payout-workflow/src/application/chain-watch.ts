// The workflow's view of a claim on chain. Runs inside the Temporal workflow sandbox:
// deterministic code only.
import { ActivityFailure, ApplicationFailure, log, proxyActivities } from '@temporalio/workflow';
import { isChainEnding, type ChainEnding, type PayoutTiming } from '../domain/payout.js';
import type { ChainActivities } from './chain-activities.js';

/** An activity failure no retry can fix: a bug in the request or the setup. */
export const isFinalFailure = (error: ActivityFailure): boolean =>
  error.cause instanceof ApplicationFailure && error.cause.nonRetryable === true;

/**
 * Asks how the claim ended. One attempt: a chain that cannot be read says nothing (null), and the
 * caller's own loop asks again, so the partner is not left unasked meanwhile.
 */
export function watchChain(claimAddress: string, timing: PayoutTiming, claimId?: string) {
  const { chainEnding } = proxyActivities<ChainActivities>({
    startToCloseTimeout: timing.submitTimeoutMs,
    retry: { maximumAttempts: 1 },
  });
  // Passed only when given, so that other runs schedule exactly what they always did.
  const reference: [string?] = claimId === undefined ? [] : [claimId];
  return async (): Promise<ChainEnding | null> => {
    try {
      const ending = await chainEnding(claimAddress, ...reference);
      return isChainEnding(ending) ? ending : null;
    } catch (error) {
      if (!(error instanceof ActivityFailure) || isFinalFailure(error)) throw error;
      log.warn('the chain could not be asked how the claim ended', { claimAddress });
      return null;
    }
  };
}

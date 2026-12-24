import {
  createTemporalClaimStarter,
  resolveTiming,
  type ClaimStarterOptions,
} from '@allowance-vault/payout-workflow';
import type { PayoutStarter } from '../application/ports.js';

/**
 * The starter over `PayoutWorkflow`. The confirmed rate is the proposal's own, so a later settings
 * change cannot reach a payout already permitted. The workflow id dedupes on the claim id.
 */
export function createTemporalPayoutStarter(
  options: Omit<ClaimStarterOptions, 'confirmedRateFor'>,
): PayoutStarter {
  // Here, not on the first payout: there the error would only show as a start that keeps failing.
  const timing = resolveTiming(options.timing);
  if (!timing.ok) throw new RangeError(timing.reason);
  return {
    start({ ratePaisePerUsdc, ...claim }) {
      const starter = createTemporalClaimStarter({
        ...options,
        confirmedRateFor: () => ratePaisePerUsdc,
      });
      return starter.start(claim);
    },
  };
}

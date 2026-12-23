import {
  createTemporalClaimStarter,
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

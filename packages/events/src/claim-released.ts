/**
 * `ClaimReleased`: a claim was released for payout. In slice 1 a fake source emits it; in slice 3
 * the indexer of the on-chain program does. The contract (ADR 0011, OQ-03) is the same for both:
 * delivery is at least once, unordered, may have gaps and may arrive late. Consumers dedupe on
 * `claimId`, never on arrival order.
 */
export interface ClaimReleased {
  readonly claimId: string;
  /** The period scope the claim reserves against. */
  readonly scope: string;
  readonly currency: string;
  /** Integer base units as a decimal string: a bigint does not survive JSON. */
  readonly amount: string;
}

/** `duplicate`: a payout for this claim id was already started, so nothing new runs. */
export type StartOutcome = 'started' | 'duplicate';

/**
 * Starts one payout per claim id. A second start for the same claim id must answer `duplicate`
 * and start nothing, whether the first payout is still running or has finished.
 */
export interface ClaimStarter {
  start(event: ClaimReleased): Promise<StartOutcome>;
}

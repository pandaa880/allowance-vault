// The claim lifecycle moved to the ledger (plan 04a): the ledger stores a claim's status only
// through `transition()`, in the same database transaction that reads the current status.
// Re-exported here so workflow code keeps one import site.
export {
  CLAIM_STATES,
  isFinal,
  transition,
  type ClaimEvent,
  type ClaimEventType,
  type ClaimState,
  type ClaimStatus,
  type FailureReason,
  type TransitionOutcome,
  type TransitionRejection,
} from '@allowance-vault/ledger';

export {
  createPayoutActivities,
  type PayoutActivities,
  type PayoutActivityDeps,
} from './application/activities.js';
export { InvalidPayoutClaim, parsePayoutClaim } from './application/payout-claim.js';
export {
  payoutStatusQuery,
  payoutWorkflow,
  type PayoutWorkflowInput,
} from './application/workflows.js';
export { answerToEnquiry, answerToSubmit } from './domain/partner-answers.js';
export {
  DEFAULT_TIMING,
  NEEDS_ATTENTION,
  alreadyHandled,
  firstMove,
  isStuck,
  nextStep,
  payoutIdOf,
  payoutKeys,
  pollDelayMs,
  resolveTiming,
  type NextStep,
  type PayContext,
  type ReserveOutcome,
  type PartnerAnswer,
  type PayoutClaim,
  type PayoutResult,
  type PayoutTiming,
  type PayoutView,
} from './domain/payout.js';
export {
  PAYOUT_TASK_QUEUE,
  createPayoutWorker,
  createTemporalClaimStarter,
  payoutWorkflowId,
  workflowsPath,
  type ClaimStarterOptions,
  type PayoutWorkerOptions,
} from './infrastructure/temporal.js';

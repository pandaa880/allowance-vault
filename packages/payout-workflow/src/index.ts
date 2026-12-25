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
  createReversalActivities,
  type PayoutActivities,
  type PayoutActivityDeps,
  type ClaimFxState,
  type ReversalActivities,
  type ReversalActivityDeps,
} from './application/activities.js';
export {
  CHAIN_SCOPE_PATTERN,
  chainScope,
  ledgerClaimId,
  parseChainScope,
} from './application/chain-claim.js';
export type { ChainClaims, ClaimDetails } from './application/ports.js';
export { InvalidPayoutClaim, parsePayoutClaim, parseRate } from './application/payout-claim.js';
export {
  createWebhookHandler,
  type WebhookAlertKind,
  type WebhookHandler,
  type WebhookReceiverDeps,
  type WebhookResult,
} from './application/webhook-receiver.js';
export {
  partnerEventSignal,
  payoutStatusQuery,
  payoutWorkflow,
  reversalWorkflow,
  type PartnerEvent,
  type PayoutWorkflowInput,
  type ReversalWorkflowInput,
} from './application/workflows.js';
export { declineSignal, reconfirmUpdate, type Reconfirmation } from './application/fx-consent.js';
export { DEFAULT_QUOTE_POLICY, type QuotePolicy, type QuoteRef } from './domain/fx.js';
export { answerToEnquiry, answerToSubmit } from './domain/partner-answers.js';
export {
  CHAIN_ENDINGS,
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
  reversalDelayMs,
  type ChainEnding,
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
  CHAIN_TASK_QUEUE,
  PAYOUT_TASK_QUEUE,
  createPayoutWorker,
  createTemporalClaimStarter,
  payoutWorkflowId,
  reversalWorkflowId,
  startReversalWorkflow,
  workflowsPath,
  type ClaimStarterOptions,
  type PayoutWorkerOptions,
  type ReversalStartInput,
} from './infrastructure/temporal.js';
export {
  WEBHOOK_BODY_LIMIT_BYTES,
  createWebhookReceiver,
} from './infrastructure/webhook-receiver.js';

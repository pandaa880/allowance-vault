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

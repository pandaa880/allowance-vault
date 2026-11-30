export {
  CLAIM_STATES,
  isFinal,
  transition,
  type ClaimEvent,
  type ClaimEventType,
  type ClaimState,
  type ClaimStatus,
  type TransitionOutcome,
  type TransitionRejection,
} from './domain/claim-lifecycle.js';
export { err, ok, type Result } from './domain/result.js';

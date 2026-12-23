import type { NewDecision } from '../../application/ports.js';

/** `bigint` becomes a digit string, so no value passes through a JS number. */
export const toJson = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'bigint' ? item.toString() : item,
  );

/** Parameters of `insertDecision`. */
export function decisionParams(senderId: string, seq: number, decision: NewDecision): unknown[] {
  return [
    decision.proposalId,
    senderId,
    decision.decisionId,
    seq,
    decision.state,
    decision.verdict,
    [...decision.reasons],
    decision.recipient?.id ?? null,
    decision.recipient?.name ?? null,
    decision.route,
    decision.period,
    decision.scope,
    decision.policyHash,
    decision.policyVersion,
    decision.rate,
    decision.claimId,
    toJson(decision.facts),
    decision.decidedAt,
  ];
}

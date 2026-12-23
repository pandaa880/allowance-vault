import type { NewDecision } from '../../application/ports.js';

/** Half of a surrogate pair on its own: Postgres cannot store it, nor U+0000. */
const LONE_SURROGATE = /\p{Surrogate}/gu;

const asText = (char: string): string => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;

/** Keeps such a character visible, as its `\uXXXX` text, instead of losing the record. */
export const escapeText = (text: string): string =>
  text.replaceAll('\u0000', asText('\u0000')).replace(LONE_SURROGATE, asText);

/** `bigint` becomes a digit string, so no value passes through a JS number. */
export const toJson = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === 'bigint') return item.toString();
    if (typeof item === 'string') return escapeText(item);
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).map(([key, field]) => [escapeText(key), field]));
  });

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
    decision.approvedDecisionId,
  ];
}

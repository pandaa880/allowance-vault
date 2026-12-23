import type { Decision } from './gate.js';

export type ApprovalOutcome = 'permitted' | 'awaiting_approval' | 'denied';

/** True when the fresh run is about exactly what the parent saw. */
const sameSubject = (seen: Decision, fresh: Decision): boolean =>
  seen.period === fresh.period &&
  seen.policyHash === fresh.policyHash &&
  seen.amount === fresh.amount &&
  seen.route === fresh.route &&
  seen.recipient?.id === fresh.recipient?.id &&
  seen.recipient?.name === fresh.recipient?.name;

/**
 * What an approval of `seen` gives when the gate, run again, says `fresh`. A reason may disappear;
 * a new one, or a changed subject, must be approved again, even if the fresh run alone says `auto`.
 */
export function approvalOutcome(seen: Decision, fresh: Decision): ApprovalOutcome {
  if (seen.verdict === 'deny' || fresh.verdict === 'deny') return 'denied';
  const nothingNew = fresh.reasons.every((reason) => seen.reasons.includes(reason));
  return nothingNew && sameSubject(seen, fresh) ? 'permitted' : 'awaiting_approval';
}

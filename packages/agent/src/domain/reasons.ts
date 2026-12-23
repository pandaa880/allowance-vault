export const DENY_REASONS = [
  'model_failure',
  'no_current_rate',
  'not_a_payout_request',
  'over_cap',
  'repeat_source_invalid',
  'route_not_available',
  'unknown_recipient',
] as const;

export const APPROVAL_REASONS = [
  'duplicate',
  'low_confidence',
  'model_risk',
  'name_check_failed',
  'no_earlier_payout',
  'over_payout_limit',
  'over_recipient_limit',
] as const;

export type Reason = (typeof DENY_REASONS)[number] | (typeof APPROVAL_REASONS)[number];
export const VERDICTS = ['auto', 'needs_approval', 'deny'] as const;
export type Verdict = (typeof VERDICTS)[number];

const denies: ReadonlySet<Reason> = new Set(DENY_REASONS);

/** `deny` wins over `needs_approval`. */
export function verdictOf(reasons: readonly Reason[]): Verdict {
  if (reasons.some((reason) => denies.has(reason))) return 'deny';
  return reasons.length > 0 ? 'needs_approval' : 'auto';
}

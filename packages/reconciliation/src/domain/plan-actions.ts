import type { ReversalReason } from '@allowance-vault/mock-partner';
import type { Finding, FindingKind, Report } from './report.js';

/** What a run may do about a claim. Neither posts money itself. */
export type Action =
  | { readonly type: 'settle'; readonly claimId: string; readonly payoutId: string }
  | {
      readonly type: 'start_reversal';
      readonly claimId: string;
      readonly payoutId: string;
      readonly reason: ReversalReason;
    };

/** `already`: there was nothing left to do. */
export type ActionResult = Action &
  (
    | { readonly outcome: 'done' | 'already' }
    | { readonly outcome: 'failed'; readonly failure: string }
  );

/** `not_booked` may sit beside a reversal: the workflow waits until the claim is booked. */
const REVERSIBLE: ReadonlySet<FindingKind> = new Set(['reversal_not_booked', 'not_booked']);

function settleActions(findings: readonly Finding[]): Action[] {
  const [only, ...others] = findings;
  if (only?.kind !== 'ready_to_settle' || others.length > 0) return [];
  return [{ type: 'settle', claimId: only.claimId, payoutId: only.payoutId }];
}

/** The one reason the partner gave for a payout; `undefined` when its lines disagree. */
function agreedReason(findings: readonly Finding[]): ReversalReason | undefined {
  const reasons = new Set(findings.map((f) => f.reason));
  return reasons.size === 1 ? findings[0]?.reason : undefined;
}

/** One claim's findings: at most one reversal per payout, and every unbooked payout needs one. */
function reversalActions(findings: readonly Finding[]): Action[] {
  if (!findings.every((f) => REVERSIBLE.has(f.kind))) return [];
  const reversals = Map.groupBy(
    findings.filter((f) => f.kind === 'reversal_not_booked'),
    (f) => f.payoutId,
  );
  if (!findings.every((f) => reversals.has(f.payoutId))) return [];
  return [...reversals].flatMap(([payoutId, own]) => {
    const claimId = own[0]?.claimId;
    const reason = agreedReason(own);
    return claimId === undefined || reason === undefined
      ? []
      : [{ type: 'start_reversal', claimId, payoutId, reason }];
  });
}

/** A claim is acted on only when it has no other problem. Pure. */
export function planActions({ findings }: Report): readonly Action[] {
  const byClaim = Map.groupBy(findings, (f) => f.claimId);
  return [...byClaim.values()].flatMap((own) => [...settleActions(own), ...reversalActions(own)]);
}

/** Non-zero when any action failed. A planned or already-done action is not a failure. */
export const exitCodeFor = (actions: readonly (Action | ActionResult)[]): 0 | 1 =>
  actions.some((action) => 'outcome' in action && action.outcome === 'failed') ? 1 : 0;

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

function reversalActions(findings: readonly Finding[]): Action[] {
  if (!findings.every((f) => REVERSIBLE.has(f.kind))) return [];
  return findings.flatMap(({ kind, claimId, payoutId, reason }) =>
    kind === 'reversal_not_booked' && reason !== undefined
      ? [{ type: 'start_reversal', claimId, payoutId, reason }]
      : [],
  );
}

/** A claim is acted on only when it has no other problem. Pure. */
export function planActions({ findings }: Report): readonly Action[] {
  const byClaim = Map.groupBy(findings, (f) => f.claimId);
  return [...byClaim.values()].flatMap((own) => [...settleActions(own), ...reversalActions(own)]);
}

/** Non-zero when any action failed. A planned or already-done action is not a failure. */
export const exitCodeFor = (actions: readonly (Action | ActionResult)[]): 0 | 1 =>
  actions.some((action) => 'outcome' in action && action.outcome === 'failed') ? 1 : 0;

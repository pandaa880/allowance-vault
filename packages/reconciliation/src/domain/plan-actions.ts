import type { ReversalReason } from '@allowance-vault/mock-partner';
import type { Finding, FindingKind, Report } from './report.js';

interface Target {
  readonly claimId: string;
  readonly payoutId: string;
  /** Set for a claim on chain: its reversal waits for the refund there. */
  readonly claimAddress?: string;
}

/** What a run may do about a claim. Neither posts money itself. */
export type Action =
  | (Target & { readonly type: 'settle' })
  | (Target & { readonly type: 'start_reversal'; readonly reason: ReversalReason });

/** Claims a run must not act on, whatever its findings say. */
export interface Holds {
  readonly noSettle: ReadonlySet<string>;
  readonly noReversal: ReadonlySet<string>;
}

const NO_HOLDS: Holds = { noSettle: new Set(), noReversal: new Set() };

const addressOf = (findings: readonly Finding[]): { claimAddress?: string } => {
  const claimAddress = findings.find((f) => f.claimAddress !== undefined)?.claimAddress;
  return claimAddress === undefined ? {} : { claimAddress };
};

/** `already`: there was nothing left to do. */
export type ActionResult = Action &
  (
    | { readonly outcome: 'done' | 'already' }
    | { readonly outcome: 'failed'; readonly failure: string }
  );

/**
 * What may sit beside a reversal. `not_booked`: the workflow waits until the claim is booked.
 * `refund_not_booked`: the USDC is back on chain, which is what the reversal books (ADR 0019).
 */
const REVERSIBLE: ReadonlySet<FindingKind> = new Set([
  'reversal_not_booked',
  'not_booked',
  'refund_not_booked',
]);

function settleActions(findings: readonly Finding[]): Action[] {
  const [only, ...others] = findings;
  if (only?.kind !== 'ready_to_settle' || others.length > 0) return [];
  const { claimId, payoutId } = only;
  return [{ type: 'settle', claimId, payoutId, ...addressOf(findings) }];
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
      : [{ type: 'start_reversal', claimId, payoutId, reason, ...addressOf(findings) }];
  });
}

/** A claim is acted on only when it has no other problem. Pure. */
export function planActions({ findings }: Report, holds: Holds = NO_HOLDS): readonly Action[] {
  const byClaim = Map.groupBy(findings, (f) => f.claimId);
  return [...byClaim].flatMap(([claimId, own]) => [
    ...(holds.noSettle.has(claimId) ? [] : settleActions(own)),
    ...(holds.noReversal.has(claimId) ? [] : reversalActions(own)),
  ]);
}

/** Non-zero when any action failed. A planned or already-done action is not a failure. */
export const exitCodeFor = (actions: readonly (Action | ActionResult)[]): 0 | 1 =>
  actions.some((action) => 'outcome' in action && action.outcome === 'failed') ? 1 : 0;

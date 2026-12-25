import type { Payout, ReversalReason } from './payout.js';

export interface PayoutStatementLine {
  readonly type: 'payout';
  readonly payoutId: string;
  readonly reference: string;
  readonly amount: string;
  readonly currency: string;
  readonly status: 'paid';
  readonly at: number;
  readonly targetAmount?: string;
  readonly targetCurrency?: string;
}

export interface ReversalStatementLine {
  readonly type: 'reversal';
  readonly payoutId: string;
  readonly reference: string;
  readonly amount: string;
  readonly currency: string;
  readonly status: 'reversed';
  readonly reason: ReversalReason;
  readonly at: number;
  readonly targetAmount?: string;
  readonly targetCurrency?: string;
}

export type StatementLine = PayoutStatementLine | ReversalStatementLine;

/** The INR leg of a quoted payout, on both of its lines so a reversal reconciles on its own. */
function targetLeg(payout: Payout): { targetAmount?: string; targetCurrency?: string } {
  const { targetAmount, targetCurrency } = payout;
  return targetAmount !== undefined && targetCurrency !== undefined
    ? { targetAmount, targetCurrency }
    : {};
}

function payoutLine(payout: Payout): PayoutStatementLine {
  return {
    type: 'payout',
    payoutId: payout.id,
    reference: payout.reference,
    amount: payout.amount,
    currency: payout.currency,
    status: 'paid',
    at: payout.paidAt ?? payout.createdAt,
    ...targetLeg(payout),
  };
}

function reversalLine(payout: Payout, at: number, reason: ReversalReason): ReversalStatementLine {
  return {
    type: 'reversal',
    payoutId: payout.id,
    reference: payout.reference,
    amount: payout.amount,
    currency: payout.currency,
    status: 'reversed',
    reason,
    at,
    ...targetLeg(payout),
  };
}

/** Only money that moved appears: paid payouts, and the reversal of a payout that was paid. */
function linesFor(payout: Payout): readonly StatementLine[] {
  if (payout.status === 'paid') {
    return [payoutLine(payout)];
  }
  if (
    payout.status === 'reversed' &&
    payout.reversedAt !== undefined &&
    payout.reversalReason !== undefined
  ) {
    return [payoutLine(payout), reversalLine(payout, payout.reversedAt, payout.reversalReason)];
  }
  return [];
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** `from` inclusive, `to` exclusive; sorted by time, then payout id, then payout before reversal. */
export function buildStatement(
  payouts: readonly Payout[],
  from: number,
  to: number,
): readonly StatementLine[] {
  return payouts
    .flatMap(linesFor)
    .filter((line) => line.at >= from && line.at < to)
    .toSorted(
      (a, b) => a.at - b.at || compareText(a.payoutId, b.payoutId) || compareText(a.type, b.type),
    );
}

export function toNdjson(lines: readonly StatementLine[]): string {
  return lines.map((line) => `${JSON.stringify(line)}\n`).join('');
}

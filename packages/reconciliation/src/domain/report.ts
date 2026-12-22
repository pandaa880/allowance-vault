import type { Currency } from '@allowance-vault/ledger';

/** One statement line, parsed. `at` is the payout's creation (or reversal) time, unix ms. */
export interface StatementEntry {
  readonly type: 'payout' | 'reversal';
  readonly payoutId: string;
  /** Our claim id, as the partner holds it. */
  readonly reference: string;
  readonly amount: bigint;
  readonly currency: string;
  readonly at: number;
}

/** `[from, to)`, unix ms. */
export interface ReportWindow {
  readonly from: number;
  readonly to: number;
}

export type FindingKind =
  | 'missing_in_ledger'
  | 'not_booked'
  | 'paid_but_failed'
  | 'missing_at_partner'
  | 'amount_mismatch'
  | 'currency_mismatch'
  | 'extra_payout'
  | 'reversal_not_booked'
  | 'unverified_receipt'
  | 'ready_to_settle';

/** Each side's amount is present when that side knows the payout's claim. */
export interface Finding {
  readonly kind: FindingKind;
  readonly claimId: string;
  readonly payoutId: string;
  readonly ledgerAmount?: bigint;
  readonly ledgerCurrency?: Currency;
  readonly statementAmount?: bigint;
  readonly statementCurrency?: string;
}

/** Claims with nothing to report, by the state they are in. */
export interface MatchedCounts {
  readonly settled: number;
  readonly reversed: number;
  /** Payout booked and matching, but the status has not reached `paid` yet. */
  readonly inProgress: number;
}

export interface Report {
  readonly window: ReportWindow;
  /** No finding other than `ready_to_settle`. */
  readonly clean: boolean;
  readonly findings: readonly Finding[];
  readonly matched: MatchedCounts;
}

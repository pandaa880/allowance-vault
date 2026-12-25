import type { Currency } from '@allowance-vault/ledger';
import type { ReversalReason } from '@allowance-vault/mock-partner';

/** One statement line, parsed. `at` is the payout's creation (or reversal) time, unix ms. */
export interface StatementEntry {
  readonly type: 'payout' | 'reversal';
  readonly payoutId: string;
  /** Our claim id, as the partner holds it. */
  readonly reference: string;
  readonly amount: bigint;
  readonly currency: string;
  readonly at: number;
  /** The partner's reason, on a reversal line. */
  readonly reason?: ReversalReason;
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
  | 'refund_without_reversal'
  | 'duplicate_line'
  | 'status_mismatch'
  | 'unverified_receipt'
  | 'ready_to_settle'
  | ChainFindingKind;

/** What the chain says against the ledger or the partner (ADR 0019). */
export type ChainFindingKind =
  | 'chain_behind'
  | 'released_not_booked'
  | 'booked_not_released'
  | 'captured_not_at_partner'
  | 'confirmed_not_at_partner'
  | 'chain_amount_mismatch'
  | 'refund_not_booked'
  | 'refund_not_on_chain'
  | 'reserve_after_ending'
  /** The partner declared on chain that a payout failed, and it shows as paid. */
  | 'payout_failed_on_chain';

/** How far a claim got on chain. `unknown`: not a claim of ours that the chain shows. */
export type ChainState =
  | 'open'
  | 'released'
  | 'confirmed'
  | 'payout_failed'
  | 'refunded'
  | 'ended_uncaptured'
  | 'unknown';

/**
 * Each side's amount is present when that side knows the payout's claim. `claimId` is empty on
 * `chain_behind`, which is about an allowance, and `payoutId` where there is no payout to name.
 */
export interface Finding {
  readonly kind: FindingKind;
  readonly claimId: string;
  readonly payoutId: string;
  readonly ledgerAmount?: bigint;
  readonly ledgerCurrency?: Currency;
  readonly statementAmount?: bigint;
  readonly statementCurrency?: string;
  /** On `reversal_not_booked`: what the reversal is started with. */
  readonly reason?: ReversalReason;
  /** The claim's address, for a claim on chain. */
  readonly claimAddress?: string;
  /** On `chain_behind`. */
  readonly allowance?: string;
  readonly chainAmount?: bigint;
  readonly chainState?: ChainState;
}

/** Claims in the window with nothing to report, by the state they are in. */
export interface MatchedCounts {
  readonly settled: number;
  readonly reversed: number;
  /** Ids of the rest: the status has not caught up with the postings (not yet `paid`). */
  readonly inProgress: readonly string[];
}

export interface Report {
  readonly window: ReportWindow;
  /** No finding other than `ready_to_settle`. */
  readonly clean: boolean;
  readonly findings: readonly Finding[];
  readonly matched: MatchedCounts;
  /** Present when the chain was compared too. */
  readonly chain?: {
    /** Claims on a wallet route: counted, never compared (ADR 0019, point 7). */
    readonly walletClaims: number;
  };
}

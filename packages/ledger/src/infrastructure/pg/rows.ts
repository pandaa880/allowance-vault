import { z } from 'zod';
import { CLAIM_EVENT_TYPES, CLAIM_STATES, FAILURE_REASONS } from '../../domain/claim-lifecycle.js';
import type {
  ClaimRecord,
  ClaimTransitionRow,
  PostSettlementAdjustment,
} from '../../domain/claims.js';
import { ADJUSTMENT_REASONS, INITIAL_CLAIM_VIEW } from '../../domain/claims.js';
import type { BoundQuote, ConfirmedRateRow, FxTerms } from '../../domain/fx.js';
import {
  ACCOUNT_KINDS,
  CURRENCIES,
  DIRECTIONS,
  type AccountKind,
  type Totals,
} from '../../domain/journal.js';

/**
 * Rows come back from the database as untyped data, so each query's result is parsed against a
 * schema instead of being trusted through a `query<T>()` type argument (which is only a cast).
 * A row that does not match throws at the edge, not later inside the domain.
 */

const idempotencyRow = z.object({ request_hash: z.string(), txn_id: z.string() });
const totalsRow = z.object({
  kind: z.enum(ACCOUNT_KINDS),
  direction: z.enum(DIRECTIONS),
  total: z.string().regex(/^\d+$/),
});
const lockKeyRow = z.object({ key: z.string().regex(/^-?\d+$/) });
const nameRow = z.object({ name: z.string() });

export const parseIdempotencyRows = (rows: unknown) => z.array(idempotencyRow).parse(rows);
export const parseTotalsRows = (rows: unknown) => z.array(totalsRow).parse(rows);
export function totalsByKind(
  rows: z.infer<typeof totalsRow>[],
): Partial<Record<AccountKind, Totals>> {
  const totals: Partial<Record<AccountKind, Totals>> = {};
  for (const row of rows) {
    const entry = (totals[row.kind] ??= { debits: 0n, credits: 0n });
    if (row.direction === 'debit') entry.debits = BigInt(row.total);
    else entry.credits = BigInt(row.total);
  }
  return totals;
}
export const parseLockKeyRows = (rows: unknown) => z.array(lockKeyRow).parse(rows);
export const parseNameRows = (rows: unknown) => z.array(nameRow).parse(rows);

const integerText = z.string().regex(/^-?\d+$/);

const claimRow = z
  .object({
    claim_id: z.string(),
    scope: z.string(),
    currency: z.enum(CURRENCIES),
    amount: integerText,
  })
  .transform((r): ClaimRecord => ({
    claimId: r.claim_id,
    scope: r.scope,
    currency: r.currency,
    amount: BigInt(r.amount),
  }));

const claimTransitionRow = z
  .object({
    claim_id: z.string(),
    seq: z.number().int().positive(),
    from_state: z.enum(CLAIM_STATES),
    event: z.enum(CLAIM_EVENT_TYPES),
    to_state: z.enum(CLAIM_STATES),
    receipt_verified: z.boolean().nullable(),
    failure_reason: z.enum(FAILURE_REASONS).nullable(),
  })
  .transform((r): ClaimTransitionRow => ({
    claimId: r.claim_id,
    seq: r.seq,
    fromState: r.from_state,
    event: r.event,
    toState: r.to_state,
    receiptVerified: r.receipt_verified,
    failureReason: r.failure_reason,
  }));

const totalsPairRow = z.object({ debits: integerText, credits: integerText });

const postSettlementAdjustmentRow = z
  .object({
    id: z.string(),
    claim_id: z.string(),
    partner_payout_id: z.string(),
    reason: z.enum(ADJUSTMENT_REASONS),
    refund_txn_id: z.string(),
    created_at: z.string(),
  })
  .transform((r): PostSettlementAdjustment => ({
    id: r.id,
    claimId: r.claim_id,
    partnerPayoutId: r.partner_payout_id,
    reason: r.reason,
    refundTxnId: r.refund_txn_id,
    createdAt: r.created_at,
  }));

const claimIdRow = z.object({ claim_id: z.string() });

const PAYOUT_KEY = /^(settle|refund):([0-9A-Fa-f-]{36}):(.+)$/;

/**
 * A settle or refund posting with the payout id read from its key. A key of any other shape
 * throws: a report that skipped the posting could call a mismatch clean.
 */
const payoutPostingRow = z
  .object({
    claim_id: z.string(),
    kind: z.enum(['settle', 'refund']),
    key: z.string().nullable(),
    booked_at: integerText,
  })
  .transform((r, ctx) => {
    const [, prefix, claimId, payoutId] = PAYOUT_KEY.exec(r.key ?? '') ?? [];
    if (prefix !== r.kind || claimId?.toLowerCase() !== r.claim_id || payoutId === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: `${r.kind} posting of claim ${r.claim_id} has no payout id in its key: ${r.key}`,
      });
      return z.NEVER;
    }
    return { claimId: r.claim_id, kind: r.kind, payoutId, bookedAt: Number(r.booked_at) };
  });

const reserveAndRefundRow = z.object({
  claim_id: z.string(),
  has_reserve: z.boolean(),
  refunded: z.boolean(),
});

const clockRow = z.object({ now_ms: integerText });

const claimTimeRow = z
  .object({
    claim_id: z.string(),
    to_state: z.enum(CLAIM_STATES).nullable(),
    since_ms: integerText,
    hold_ends_at_ms: integerText.nullable(),
  })
  .transform((r) => ({
    claimId: r.claim_id,
    state: r.to_state ?? INITIAL_CLAIM_VIEW.status.state,
    sinceMs: Number(r.since_ms),
    holdEndsAtMs: r.hold_ends_at_ms === null ? null : Number(r.hold_ends_at_ms),
  }));

const scopedClaimRow = z
  .object({
    claim_id: z.string(),
    opened_at: integerText,
    reserve: integerText,
    reserved_at: integerText.nullable(),
    returned_at: integerText.nullable(),
  })
  .transform((r) => ({
    claimId: r.claim_id,
    openedAt: Number(r.opened_at),
    reserve: BigInt(r.reserve),
    reservedAt: r.reserved_at === null ? null : Number(r.reserved_at),
    returnedAt: r.returned_at === null ? null : Number(r.returned_at),
  }));

export const parseScopedClaimRows = (rows: unknown) => z.array(scopedClaimRow).parse(rows);
export const parseClockRows = (rows: unknown) => z.tuple([clockRow]).parse(rows)[0];
export const parseClaimTimeRows = (rows: unknown) => z.array(claimTimeRow).parse(rows);

export const parseReserveAndRefundRows = (rows: unknown) =>
  z.array(reserveAndRefundRow).parse(rows);
export const parseClaimIdRows = (rows: unknown) => z.array(claimIdRow).parse(rows);
export const parsePayoutPostingRows = (rows: unknown) => z.array(payoutPostingRow).parse(rows);
export const parseClaimRows = (rows: unknown) => z.array(claimRow).parse(rows);
export const parseClaimTransitionRows = (rows: unknown) => z.array(claimTransitionRow).parse(rows);
export const parseTotalsPairRows = (rows: unknown) => z.array(totalsPairRow).parse(rows);
export const parsePostSettlementAdjustmentRows = (rows: unknown) =>
  z.array(postSettlementAdjustmentRow).parse(rows);

const fxTermsRow = z
  .object({
    policy_id: z.string(),
    policy_version: z.number().int().positive(),
    band_bps: z.number().int().nonnegative(),
    hold_ttl_ms: integerText,
  })
  .transform((r): FxTerms => ({
    policyId: r.policy_id,
    policyVersion: r.policy_version,
    bandBps: r.band_bps,
    holdTtlMs: Number(r.hold_ttl_ms),
  }));

const confirmedRateRow = z
  .object({
    seq: z.number().int().positive(),
    rate: integerText,
    idempotency_key: z.string().nullable(),
  })
  .transform((r): ConfirmedRateRow => ({
    seq: r.seq,
    ratePaisePerUsdc: BigInt(r.rate),
    idempotencyKey: r.idempotency_key,
  }));

const quoteRow = z
  .object({
    claim_id: z.string(),
    quote_id: z.string(),
    rate: integerText,
    target_paise: integerText,
    created_at_ms: integerText,
    expires_at_ms: integerText,
  })
  .transform((r): { claimId: string; quote: BoundQuote } => ({
    claimId: r.claim_id,
    quote: {
      quoteId: r.quote_id,
      ratePaisePerUsdc: BigInt(r.rate),
      targetPaise: BigInt(r.target_paise),
      createdAt: Number(r.created_at_ms),
      expiresAt: Number(r.expires_at_ms),
    },
  }));

export const parseFxTermsRows = (rows: unknown) => z.array(fxTermsRow).parse(rows);
export const parseConfirmedRateRows = (rows: unknown) => z.array(confirmedRateRow).parse(rows);
export const parseQuoteRows = (rows: unknown) => z.array(quoteRow).parse(rows);

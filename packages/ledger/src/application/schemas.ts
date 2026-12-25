import { z } from 'zod';
import type { ClaimEvent } from '../domain/claim-lifecycle.js';
import { ADJUSTMENT_REASONS, type AdjustmentReason, type ClaimRecord } from '../domain/claims.js';
import { InvalidRequest } from '../domain/errors.js';
import type { BoundQuote, FxTerms } from '../domain/fx.js';
import {
  ACCOUNT_KINDS,
  CURRENCIES,
  DIRECTIONS,
  MAX_AMOUNT,
  type Currency,
  type PostingRequest,
} from '../domain/journal.js';

/**
 * Boundary validation. Callers (a workflow activity, a script, anything that deserialised JSON)
 * are untrusted, so every request is parsed here before it reaches the journal. The patterns
 * mirror the SQL CHECK constraints in 0001_init.sql, which stay as the second line of defence;
 * `test/integration/schema-agreement.test.ts` fails if the two disagree. Parsing also copies the
 * request, so later changes by the caller cannot alter what was validated.
 */

/** No "/" so that an account id "<scope>/<kind>" is unambiguous. */
export const SCOPE_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
/** A partner payout id, the second half of `refund:<claimId>:<partnerPayoutId>` and its kin. */
export const PARTNER_PAYOUT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,100}$/;
export const POLICY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
export const QUOTE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,255}$/;
export const TXN_KIND_PATTERN = /^[a-z][a-z_-]{0,39}$/;
/** Hyphenated form only: stricter than Postgres' uuid input, which is safe. */
const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const MAX_KEY_BYTES = 200;

const idempotencyKey = z
  .string()
  .min(1)
  .refine((key) => new TextEncoder().encode(key).length <= MAX_KEY_BYTES, {
    message: `at most ${MAX_KEY_BYTES} bytes`,
  });

const entry = z.object({
  account: z.object({
    scope: z.string().regex(SCOPE_PATTERN),
    kind: z.enum(ACCOUNT_KINDS),
  }),
  direction: z.enum(DIRECTIONS),
  // Range and sign are domain rules (InvalidAmount); here only the runtime type is checked, so a
  // JS number sent by mistake is rejected instead of throwing a TypeError inside a sum.
  amount: z.bigint(),
});

/**
 * Lower-cased, the form Postgres returns a uuid in: the claim lock hashes this text and replays
 * compare it, so another spelling of one id must not take another lock or look like another claim.
 */
const claimId = z.string().regex(UUID_PATTERN).toLowerCase();

const postingRequest = z.object({
  idempotencyKey,
  kind: z.string().regex(TXN_KIND_PATTERN),
  claimId: claimId.nullable(),
  currency: z.enum(CURRENCIES),
  entries: z.array(entry),
});

const claimRecord = z.object({
  claimId,
  scope: z.string().regex(SCOPE_PATTERN),
  currency: z.enum(CURRENCIES),
  amount: z.bigint().min(1n).max(MAX_AMOUNT),
});

const claimEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('reserved') }),
  z.object({ type: z.literal('reserve_refused') }),
  z.object({ type: z.literal('submit_unknown') }),
  z.object({ type: z.literal('partner_paid'), receiptVerified: z.boolean() }),
  z.object({ type: z.literal('partner_failed') }),
  z.object({ type: z.literal('reconciled') }),
  z.object({ type: z.literal('fx_hold') }),
  z.object({ type: z.literal('reconfirmed') }),
  z.object({ type: z.literal('fx_declined') }),
  z.object({ type: z.literal('fx_hold_expired') }),
  z.object({ type: z.literal('ended_on_chain') }),
  z.object({ type: z.literal('partner_reversed') }),
]);

const partnerPayoutId = z.string().regex(PARTNER_PAYOUT_ID_PATTERN);

const reverseClaim = z.object({
  claimId,
  partnerPayoutId,
  currentScope: z.string().regex(SCOPE_PATTERN),
  adjustmentReason: z.enum(ADJUSTMENT_REASONS),
});

const recordFxAdjustment = z.object({
  claimId,
  partnerPayoutId,
  amount: z.bigint(),
});

/** A rate or a paise amount: positive and within a Postgres bigint. */
const positiveBigint = z.bigint().min(1n).max(MAX_AMOUNT);
const unixMs = z.int().min(1);
const MAX_INT4 = 2_147_483_647;

const raiseFunding = z.object({
  scope: z.string().regex(SCOPE_PATTERN),
  currency: z.enum(CURRENCIES),
  total: z.bigint().min(1n).max(MAX_AMOUNT),
});

const fxTerms = z.object({
  policyId: z.string().regex(POLICY_ID_PATTERN),
  policyVersion: z.int().min(1).max(MAX_INT4),
  bandBps: z.int().min(0).max(10_000),
  holdTtlMs: z.int().min(1),
});

const recordFxTerms = z.object({
  claimId,
  terms: fxTerms,
  ratePaisePerUsdc: positiveBigint,
});

const recordConfirmedRate = z.object({
  claimId,
  idempotencyKey,
  ratePaisePerUsdc: positiveBigint,
});

const boundQuote = z
  .object({
    quoteId: z.string().regex(QUOTE_ID_PATTERN),
    ratePaisePerUsdc: positiveBigint,
    targetPaise: positiveBigint,
    createdAt: unixMs,
    expiresAt: unixMs,
  })
  .refine((quote) => quote.expiresAt > quote.createdAt, {
    message: 'expiresAt must be after createdAt',
    path: ['expiresAt'],
  });

const bindQuote = z.object({ claimId, quote: boundQuote });

/** Parses with `schema`, or throws `InvalidRequest` naming `what`, with the zod error as `cause`. */
function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown, what: string): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new InvalidRequest(`invalid ${what}: ${z.prettifyError(parsed.error)}`, {
      cause: parsed.error,
    });
  }
  return parsed.data;
}

/** Throws `InvalidRequest` (with the zod error as `cause`) when `input` is not a valid request. */
export const parsePostingRequest = (input: unknown): PostingRequest =>
  parseOrThrow(postingRequest, input, 'posting request');

export const parseClaimRecord = (input: unknown): ClaimRecord =>
  parseOrThrow(claimRecord, input, 'claim');

export const parseClaimId = (input: unknown): string => parseOrThrow(claimId, input, 'claim id');

export const parseClaimEvent = (input: unknown): ClaimEvent =>
  parseOrThrow(claimEvent, input, 'claim event');

export interface ReverseClaimInput {
  readonly claimId: string;
  readonly partnerPayoutId: string;
  /** The period scope open now; the restore posts only when it equals the claim's scope. */
  readonly currentScope: string;
  readonly adjustmentReason: AdjustmentReason;
}

export interface RecordFxAdjustmentInput {
  readonly claimId: string;
  readonly partnerPayoutId: string;
  readonly amount: bigint;
}

export const parseReverseClaim = (input: unknown): ReverseClaimInput =>
  parseOrThrow(reverseClaim, input, 'reverse claim');

export const parseRecordFxAdjustment = (input: unknown): RecordFxAdjustmentInput =>
  parseOrThrow(recordFxAdjustment, input, 'fx adjustment');

export interface RaiseFundingInput {
  readonly scope: string;
  readonly currency: Currency;
  /** What the scope must have been funded with in all, not what to add. */
  readonly total: bigint;
}

export const parseRaiseFunding = (input: unknown): RaiseFundingInput =>
  parseOrThrow(raiseFunding, input, 'funding');

export interface RecordFxTermsInput {
  readonly claimId: string;
  readonly terms: FxTerms;
  /** The rate the family confirmed, the first band anchor. */
  readonly ratePaisePerUsdc: bigint;
}

export interface RecordConfirmedRateInput {
  readonly claimId: string;
  /** One key per confirmation (e.g. the signal's id), so a redelivery adds no second rate. */
  readonly idempotencyKey: string;
  readonly ratePaisePerUsdc: bigint;
}

export interface BindQuoteInput {
  readonly claimId: string;
  readonly quote: BoundQuote;
}

export const parseRecordFxTerms = (input: unknown): RecordFxTermsInput =>
  parseOrThrow(recordFxTerms, input, 'fx terms');

export const parseRecordConfirmedRate = (input: unknown): RecordConfirmedRateInput =>
  parseOrThrow(recordConfirmedRate, input, 'confirmed rate');

export const parseBindQuote = (input: unknown): BindQuoteInput =>
  parseOrThrow(bindQuote, input, 'quote');

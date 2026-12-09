import { createHash } from 'node:crypto';
import { InvalidAmount, InvalidRequest, UnbalancedTransaction } from './errors.js';

/**
 * The lists below are the single source for these value sets. The SQL CHECK constraints repeat
 * them; `test/integration/schema-agreement.test.ts` fails if the two ever drift apart.
 */

/** Integer base units only: USDC 6 decimals, INR paise. Never a float. */
export const CURRENCIES = ['USDC', 'INR'] as const;
export type Currency = (typeof CURRENCIES)[number];

/**
 * `source` is the system counter-account that makes flows balance. `unused` is not an
 * account: it is derived per scope (ADR 0012).
 */
export const ACCOUNT_KINDS = [
  'source',
  'authorized',
  'reserved',
  'released',
  'refunded',
  'fx_adjustment',
  'restored',
] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];

export const DIRECTIONS = ['debit', 'credit'] as const;
export type Direction = (typeof DIRECTIONS)[number];

export interface AccountRef {
  /** A period or claim the account belongs to. */
  readonly scope: string;
  readonly kind: AccountKind;
}

export interface EntryInput {
  readonly account: AccountRef;
  readonly direction: Direction;
  readonly amount: bigint;
}

export interface PostingRequest {
  readonly idempotencyKey: string;
  readonly kind: string;
  readonly claimId: string | null;
  readonly currency: Currency;
  readonly entries: readonly EntryInput[];
}

export const accountId = ({ scope, kind }: AccountRef): string => `${scope}/${kind}`;

/** Distinct scopes the entries touch, sorted by name. */
export const touchedScopes = (entries: readonly EntryInput[]): string[] =>
  [...new Set(entries.map((e) => e.account.scope))].toSorted();

const sum = (entries: readonly EntryInput[], direction: Direction): bigint =>
  entries.filter((e) => e.direction === direction).reduce((total, e) => total + e.amount, 0n);

/** Largest value a Postgres bigint column holds. */
export const MAX_AMOUNT = 2n ** 63n - 1n;

/** L2: debits equal credits, at least two entries, every amount in 1..MAX_AMOUNT. */
export function assertBalanced(entries: readonly EntryInput[]): void {
  if (entries.length < 2)
    throw new UnbalancedTransaction('a transaction needs at least two entries');
  if (entries.some((e) => e.amount <= 0n || e.amount > MAX_AMOUNT))
    throw new InvalidAmount(`amounts must be between 1 and ${MAX_AMOUNT}`);
  if (sum(entries, 'debit') !== sum(entries, 'credit')) {
    throw new UnbalancedTransaction('debits do not equal credits');
  }
}

/**
 * `refunded` is debit-normal and only ever goes up: a credit to it would lower the cumulative
 * refund figure and erase the audit trail (ADR 0012 addendum 2026-12-09). The database repeats
 * this as `journal_entries_refunded_debit_only_ck`; this is the caller-facing refusal.
 */
/**
 * Kinds that record facts which only grow: refunds and FX differences. A credit would lower the
 * figure, which for `refunded` erases the audit trail and for `fx_adjustment` manufactures cap
 * (`unused` subtracts both). The database repeats both rules as CHECK constraints (0003).
 */
const DEBIT_ONLY_KINDS: ReadonlySet<AccountKind> = new Set(['refunded', 'fx_adjustment']);

/**
 * The only claim postings a caller may make, as [debited kind, credited kind]: reserve, settle and
 * release. Refund, restore and FX postings for a claim are made only by `reverseClaim` and
 * `recordFxAdjustment`, which check the claim's state first. Without this, a caller could debit
 * `released` from `source` for a claim that was never paid, then refund and restore it: cap from
 * nothing (found in review of 05b).
 */
const CALLER_CLAIM_SHAPES: readonly (readonly [AccountKind, AccountKind])[] = [
  ['reserved', 'source'],
  ['released', 'reserved'],
  ['source', 'reserved'],
];

/** Idempotency keys the ledger builds itself; a caller pre-claiming one could block a reversal. */
export const INTERNAL_KEY_PREFIXES = ['refund:', 'restore:', 'fx:'] as const;

function isCallerClaimShape(entries: readonly EntryInput[]): boolean {
  if (entries.length !== 2) return false;
  const debit = entries.find((e) => e.direction === 'debit');
  const credit = entries.find((e) => e.direction === 'credit');
  if (!debit || !credit) return false;
  return CALLER_CLAIM_SHAPES.some(
    ([debited, credited]) => debit.account.kind === debited && credit.account.kind === credited,
  );
}

/** Rules for postings that come from a caller (`postTransaction`), not from the ledger itself. */
export function assertCallerPosting(request: PostingRequest): void {
  if (
    request.entries.some((e) => DEBIT_ONLY_KINDS.has(e.account.kind) && e.direction === 'credit')
  ) {
    throw new InvalidRequest('refunded and fx_adjustment can only be debited');
  }
  if (INTERNAL_KEY_PREFIXES.some((prefix) => request.idempotencyKey.startsWith(prefix))) {
    throw new InvalidRequest(
      'idempotency keys starting with refund:, restore: or fx: are reserved',
    );
  }
  if (request.claimId !== null && !isCallerClaimShape(request.entries)) {
    throw new InvalidRequest('a claim posting must be a reserve, settle or release');
  }
}

/**
 * Hash of everything except the key, so a replay with a changed request is detectable (L3).
 *
 * Security reasoning: if two different requests could share a hash, a stolen or reused key could
 * replay as "same request" and the second posting would be silently dropped. Two properties
 * prevent that. SHA-256 is collision resistant, and the encoding is unambiguous: JSON arrays
 * delimit every field, so ("ab", "c") can never encode like ("a", "bc"). The hash is
 * order-sensitive on purpose: a retry must repeat the request exactly.
 */
export function requestHash(request: PostingRequest): string {
  const canonical = JSON.stringify({
    kind: request.kind,
    claimId: request.claimId,
    currency: request.currency,
    entries: request.entries.map((e) => [
      e.account.scope,
      e.account.kind,
      e.direction,
      e.amount.toString(),
    ]),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export interface PeriodSummary {
  readonly authorized: bigint;
  readonly reserved: bigint;
  readonly released: bigint;
  readonly refunded: bigint;
  readonly fxAdjustment: bigint;
  /** Cap given back to a period whose reversal settled in the same period (credit-normal). */
  readonly restored: bigint;
  /** Derived: authorized minus everything that has left the pool, plus cap restored. */
  readonly unused: bigint;
}

export interface Totals {
  debits: bigint;
  credits: bigint;
}

/** `authorized` and `restored` are credit-normal (credits minus debits); the rest are debit-normal. */
export function summarize(totals: Partial<Record<AccountKind, Totals>>): PeriodSummary {
  const debitNet = (kind: AccountKind): bigint =>
    (totals[kind]?.debits ?? 0n) - (totals[kind]?.credits ?? 0n);
  const authorized = -debitNet('authorized');
  const restored = -debitNet('restored');
  const reserved = debitNet('reserved');
  const released = debitNet('released');
  const refunded = debitNet('refunded');
  const fxAdjustment = debitNet('fx_adjustment');
  return {
    authorized,
    reserved,
    released,
    refunded,
    fxAdjustment,
    restored,
    unused: authorized - reserved - released - refunded - fxAdjustment + restored,
  };
}

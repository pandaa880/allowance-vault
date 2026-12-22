import type { ClaimState } from '../domain/claim-lifecycle.js';
import type { ClaimRejection, FxRejection } from '../domain/errors.js';
import { sameQuote, sameTerms, type ClaimFx } from '../domain/fx.js';
import { err, ok, type Result } from '../domain/result.js';
import { currentView } from './claim-view.js';
import type { LedgerRepository, LedgerTx } from './ports.js';
import {
  parseBindQuote,
  parseClaimId,
  parseRecordConfirmedRate,
  parseRecordFxTerms,
  type BindQuoteInput,
  type RecordConfirmedRateInput,
  type RecordFxTermsInput,
} from './schemas.js';

export interface FxWriteResult {
  readonly status: 'created' | 'replayed';
}

export interface ConfirmedRateResult extends FxWriteResult {
  /** Position of this rate among the claim's confirmed rates (the first one is 1). */
  readonly seq: number;
}

/**
 * The FX records of a claim (ADR 0014). Every write takes the claim lock `applyClaimEvent` takes,
 * so the status it checks cannot change before it commits. An exact repeat is `replayed` whatever
 * the claim's status is by then; another value under the same identity is `FxConflict`.
 */
export interface FxLedger {
  /** Records the policy snapshot and the first confirmed rate, once per claim. */
  recordFxTerms(cmd: RecordFxTermsInput): Promise<Result<FxWriteResult, FxRejection>>;
  /** A rate the family re-confirmed; only while `fx_hold`, once per `idempotencyKey`. */
  recordConfirmedRate(
    cmd: RecordConfirmedRateInput,
  ): Promise<Result<ConfirmedRateResult, FxRejection>>;
  /** Binds a quote; needs the terms, and the claim `reserved` or `payout_unknown`. */
  bindQuote(cmd: BindQuoteInput): Promise<Result<FxWriteResult, FxRejection>>;
  claimFx(claimId: unknown): Promise<Result<ClaimFx, ClaimRejection>>;
}

const QUOTABLE_STATES: ReadonlySet<ClaimState> = new Set(['reserved', 'payout_unknown']);

const conflict = (claimId: string, record: 'terms' | 'confirmed_rate' | 'quote') =>
  err({ kind: 'FxConflict', claimId, record } as const);

/** Locks the claim; false when it was never opened. */
async function lockKnownClaim(tx: LedgerTx, claimId: string): Promise<boolean> {
  await tx.lockClaim(claimId);
  return (await tx.findClaim(claimId)) !== undefined;
}

const unknownClaim = (claimId: string) => err({ kind: 'UnknownClaim', claimId } as const);

async function recordTermsInTx(
  tx: LedgerTx,
  { claimId, terms, ratePaisePerUsdc }: RecordFxTermsInput,
): Promise<Result<FxWriteResult, FxRejection>> {
  if (!(await lockKnownClaim(tx, claimId))) return unknownClaim(claimId);
  const stored = await tx.findFxTerms(claimId);
  if (stored) {
    const [first] = await tx.listConfirmedRates(claimId);
    const same = sameTerms(stored, terms) && first?.ratePaisePerUsdc === ratePaisePerUsdc;
    return same ? ok({ status: 'replayed' }) : conflict(claimId, 'terms');
  }
  await tx.insertFxTerms(claimId, terms);
  await tx.insertConfirmedRate(claimId, { seq: 1, ratePaisePerUsdc, idempotencyKey: null });
  return ok({ status: 'created' });
}

async function recordRateInTx(
  tx: LedgerTx,
  { claimId, idempotencyKey, ratePaisePerUsdc }: RecordConfirmedRateInput,
): Promise<Result<ConfirmedRateResult, FxRejection>> {
  if (!(await lockKnownClaim(tx, claimId))) return unknownClaim(claimId);
  const rates = await tx.listConfirmedRates(claimId);
  const earlier = rates.find((rate) => rate.idempotencyKey === idempotencyKey);
  if (earlier) {
    return earlier.ratePaisePerUsdc === ratePaisePerUsdc
      ? ok({ status: 'replayed', seq: earlier.seq })
      : conflict(claimId, 'confirmed_rate');
  }
  const { state } = (await currentView(tx, claimId)).status;
  if (state !== 'fx_hold') return err({ kind: 'FxStateRefused', claimId, state });
  const last = rates.at(-1);
  if (!last) return err({ kind: 'FxTermsMissing', claimId });
  const seq = last.seq + 1;
  await tx.insertConfirmedRate(claimId, { seq, ratePaisePerUsdc, idempotencyKey });
  return ok({ status: 'created', seq });
}

async function bindQuoteInTx(
  tx: LedgerTx,
  { claimId, quote }: BindQuoteInput,
): Promise<Result<FxWriteResult, FxRejection>> {
  if (!(await lockKnownClaim(tx, claimId))) return unknownClaim(claimId);
  const earlier = await tx.findQuote(quote.quoteId);
  if (earlier) {
    const same = earlier.claimId === claimId && sameQuote(earlier.quote, quote);
    return same ? ok({ status: 'replayed' }) : conflict(claimId, 'quote');
  }
  const { state } = (await currentView(tx, claimId)).status;
  if (!QUOTABLE_STATES.has(state)) return err({ kind: 'FxStateRefused', claimId, state });
  if (!(await tx.findFxTerms(claimId))) return err({ kind: 'FxTermsMissing', claimId });
  // `exists` here means another claim took the id since the read above (another claim's lock).
  const inserted = await tx.insertQuote(claimId, quote);
  return inserted === 'inserted' ? ok({ status: 'created' }) : conflict(claimId, 'quote');
}

async function claimFxInTx(
  tx: LedgerTx,
  claimId: string,
): Promise<Result<ClaimFx, ClaimRejection>> {
  // Locked so that terms, rates and quotes are read as of one moment.
  if (!(await lockKnownClaim(tx, claimId))) return unknownClaim(claimId);
  const terms = (await tx.findFxTerms(claimId)) ?? null;
  const rates = await tx.listConfirmedRates(claimId);
  return ok({
    terms,
    confirmedRates: rates.map(({ seq, ratePaisePerUsdc }) => ({ seq, ratePaisePerUsdc })),
    quotes: await tx.listQuotes(claimId),
  });
}

/** Inputs are parsed (and copied) before a connection is taken, like every other use case. */
export function createFxLedger(repo: LedgerRepository): FxLedger {
  return {
    recordFxTerms: async (input) => {
      const cmd = parseRecordFxTerms(input);
      return repo.withTransaction((tx) => recordTermsInTx(tx, cmd));
    },
    recordConfirmedRate: async (input) => {
      const cmd = parseRecordConfirmedRate(input);
      return repo.withTransaction((tx) => recordRateInTx(tx, cmd));
    },
    bindQuote: async (input) => {
      const cmd = parseBindQuote(input);
      return repo.withTransaction((tx) => bindQuoteInTx(tx, cmd));
    },
    claimFx: async (claimIdInput) => {
      const claimId = parseClaimId(claimIdInput);
      return repo.withTransaction((tx) => claimFxInTx(tx, claimId));
    },
  };
}

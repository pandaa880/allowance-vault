// Composition root: the only place that wires adapters and platform APIs to use cases.
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { createLedger, type Ledger } from './application/ledger.js';
import type {
  ClaimReserveReader,
  ClaimTimesReader,
  LedgerReader,
  PeriodFactsReader,
  ScopedClaimsReader,
} from './application/ports.js';
import {
  PgLedgerReader,
  type PgLedgerReaderOptions,
} from './infrastructure/pg/pg-ledger-reader.js';
import {
  PgLedgerRepository,
  type PgLedgerOptions,
} from './infrastructure/pg/pg-ledger-repository.js';

export {
  createLedger,
  type ClaimPosting,
  type FundAllowance,
  type Ledger,
  type OpenClaimResult,
  type PostOutcome,
  type PostResult,
  type RaiseFundingResult,
  type ReserveClaim,
  type ReverseClaimResult,
} from './application/ledger.js';
export type { ConfirmedRateResult, FxLedger, FxWriteResult } from './application/fx.js';
export type {
  ClaimFactsQuery,
  LedgerReader,
  LedgerRepository,
  LedgerTx,
  ClaimCapFact,
  ClaimReserveReader,
  ClaimTime,
  ClaimTimes,
  ClaimTimesReader,
  PeriodFacts,
  PeriodFactsQuery,
  PeriodFactsReader,
  ScopedClaimFacts,
  ScopedClaimsReader,
} from './application/ports.js';
/** Callers validating at their own edge (e.g. a payout starter) use the ledger's scope rule. */
export {
  PARTNER_PAYOUT_ID_PATTERN,
  POLICY_ID_PATTERN,
  QUOTE_ID_PATTERN,
  SCOPE_PATTERN,
  type BindQuoteInput,
  type RaiseFundingInput,
  type RecordConfirmedRateInput,
  type RecordFxTermsInput,
  type RecordFxAdjustmentInput,
  type ReverseClaimInput,
} from './application/schemas.js';
export * from './domain/claim-lifecycle.js';
export { ADJUSTMENT_REASONS } from './domain/claims.js';
export type {
  AdjustmentReason,
  BookedPayout,
  ClaimFacts,
  ClaimRecord,
  ClaimView,
  PostSettlementAdjustment,
} from './domain/claims.js';
export * from './domain/errors.js';
export type { BoundQuote, ClaimFx, ConfirmedRate, FxTerms } from './domain/fx.js';
export * from './domain/journal.js';
export * from './domain/result.js';
export type { PgLedgerReaderOptions } from './infrastructure/pg/pg-ledger-reader.js';
export { migrate, type MigrateOptions } from './infrastructure/pg/migrate.js';
export {
  createPgPool,
  PgLedgerRepository,
  type PgLedgerOptions,
} from './infrastructure/pg/pg-ledger-repository.js';

export const createPgLedger = (pool: Pick<Pool, 'connect'>, options?: PgLedgerOptions): Ledger =>
  createLedger({ repo: new PgLedgerRepository(pool, options), newId: randomUUID });

export const createPgLedgerReader = (
  pool: Pick<Pool, 'connect'>,
  options?: PgLedgerReaderOptions,
): LedgerReader & PeriodFactsReader & ClaimTimesReader & ClaimReserveReader & ScopedClaimsReader =>
  new PgLedgerReader(pool, options);

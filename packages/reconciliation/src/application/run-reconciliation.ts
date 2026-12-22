import type { LedgerReader } from '@allowance-vault/ledger';
import { z } from 'zod';
import { reconcile } from '../domain/reconcile.js';
import type { Report, ReportWindow, StatementEntry } from '../domain/report.js';

/** How far before the window the statement is fetched: a line is older than its booking. */
export const DEFAULT_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** How long ago a window must have ended: a payout just made may not be booked yet. */
export const DEFAULT_SAFETY_MARGIN_MS = 60_000;

/** The last millisecond a JS `Date` can hold. */
const MAX_DATE_MS = 8_640_000_000_000_000;

/** Port: the partner's statement for `[from, to)`. Throws rather than return part of it. */
export interface StatementSource {
  statement(from: number, to: number): Promise<readonly StatementEntry[]>;
}

export interface ReconciliationDeps {
  readonly source: StatementSource;
  readonly ledger: LedgerReader;
  /** Unix ms now. */
  readonly now: () => number;
}

export interface ReconciliationOptions {
  readonly lookbackMs?: number;
  readonly safetyMarginMs?: number;
}

const unixMs = z.number().int().nonnegative().max(MAX_DATE_MS);
const request = z
  .object({ from: unixMs, to: unixMs, lookbackMs: unixMs, safetyMarginMs: unixMs })
  .refine((r) => r.from <= r.to, { message: 'from must not be after to' });

/** A claim reference the ledger can look up; anything else is by definition unknown to it. */
const claimId = z.guid();

/** Reads both sides and compares them. Writes nothing. */
export async function runReconciliation(
  { source, ledger, now }: ReconciliationDeps,
  window: ReportWindow,
  {
    lookbackMs = DEFAULT_LOOKBACK_MS,
    safetyMarginMs = DEFAULT_SAFETY_MARGIN_MS,
  }: ReconciliationOptions = {},
): Promise<Report> {
  const { from, to } = request.parse({ ...window, lookbackMs, safetyMarginMs });
  if (to > now() - safetyMarginMs) {
    throw new Error(`window is not closed: it must end ${safetyMarginMs} ms or more before now`);
  }
  // Statement first: a payout booked while we fetch is then already in the ledger read.
  const statement = await source.statement(Math.max(0, from - lookbackMs), to);
  const lines = statement.filter((line) => line.at < to);
  const references = lines.map((line) => line.reference.toLowerCase());
  const claims = await ledger.claimFacts({
    claimIds: [...new Set(references.filter((ref) => claimId.safeParse(ref).success))],
    bookedFrom: from,
    bookedTo: to,
  });
  return reconcile(lines, claims, { from, to });
}

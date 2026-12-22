import type { LedgerReader } from '@allowance-vault/ledger';
import { z } from 'zod';
import { reconcile } from '../domain/reconcile.js';
import type { Report, ReportWindow, StatementEntry } from '../domain/report.js';

/** How far before the window the statement is fetched: a line is older than its booking. */
export const DEFAULT_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** Port: the partner's statement for `[from, to)`. Throws rather than return part of it. */
export interface StatementSource {
  statement(from: number, to: number): Promise<readonly StatementEntry[]>;
}

export interface ReconciliationDeps {
  readonly source: StatementSource;
  readonly ledger: LedgerReader;
}

const unixMs = z.number().int().nonnegative();
const options = z
  .object({ from: unixMs, to: unixMs, lookbackMs: unixMs })
  .refine((o) => o.from <= o.to, { message: 'from must not be after to' });

/** A claim reference the ledger can look up; anything else is by definition unknown to it. */
const claimId = z.guid();

/** Reads both sides and compares them. Writes nothing. */
export async function runReconciliation(
  { source, ledger }: ReconciliationDeps,
  window: ReportWindow,
  lookbackMs: number = DEFAULT_LOOKBACK_MS,
): Promise<Report> {
  const { from, to } = options.parse({ ...window, lookbackMs });
  // Statement first: a payout booked while we fetch is then already in the ledger read.
  const lines = await source.statement(Math.max(0, from - lookbackMs), to);
  const references = lines.map((line) => line.reference.toLowerCase());
  const claims = await ledger.claimFacts({
    claimIds: [...new Set(references.filter((ref) => claimId.safeParse(ref).success))],
    bookedFrom: from,
    bookedTo: to,
  });
  return reconcile(lines, claims, { from, to });
}

/** Test-only SQL (same rule as the ledger's: no SQL anywhere else in the package). */
export const createDatabase = (name: string): string => `CREATE DATABASE ${safeName(name)}`;
/** No `WITH (FORCE)`: `pool.end()` resolves before its backends have exited, and killing one
 * then surfaces as an unhandled 57P01. A plain drop waits a few seconds for them, and still
 * fails loudly if a connection was leaked. */
export const dropDatabase = (name: string): string => `DROP DATABASE ${safeName(name)}`;

/** Identifiers cannot be bound parameters, so only checked names are accepted. */
function safeName(name: string): string {
  if (!/^[a-z0-9_]{1,63}$/.test(name)) throw new Error(`unsafe database name: ${name}`);
  return name;
}

/** Rows in every ledger table: a read-only run leaves all of them as they were. */
export const ledgerRowCounts = `SELECT
  (SELECT count(*) FROM ledger.scopes)::int AS scopes,
  (SELECT count(*) FROM ledger.accounts)::int AS accounts,
  (SELECT count(*) FROM ledger.transactions)::int AS transactions,
  (SELECT count(*) FROM ledger.journal_entries)::int AS entries,
  (SELECT count(*) FROM ledger.idempotency_keys)::int AS keys,
  (SELECT count(*) FROM ledger.claims)::int AS claims,
  (SELECT count(*) FROM ledger.claim_transitions)::int AS transitions,
  (SELECT count(*) FROM ledger.post_settlement_adjustments)::int AS adjustments`;

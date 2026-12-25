// Test-only attack and inspection SQL.
export const testQueries = {
  moveRate: 'UPDATE vault.claim_details SET confirmed_rate = confirmed_rate + 1',
  matchedAgo: `UPDATE chain.allowances SET trusted = true, matched_at = now() - $2 * interval '1 second'
    WHERE address = $1`,
  transactionsOfClaim: `SELECT kind FROM ledger.transactions WHERE claim_id = $1 ORDER BY kind`,
  countLedgerRows: 'SELECT count(*)::int AS n FROM ledger.transactions',
} as const;

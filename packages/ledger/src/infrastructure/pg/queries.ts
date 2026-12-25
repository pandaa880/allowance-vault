/**
 * Every SQL statement the ledger runs, as a named constant. Nothing else in the package writes
 * SQL inline, so each statement can be read in one place and exercised on its own (see
 * `test/integration/queries.test.ts`). Parameters are always bound (`$1`, ...), never interpolated.
 * Tables are always named with their schema (`ledger.`), never through the session's search_path.
 *
 * Money: amounts go in as strings cast with `::bigint[]`; sums come out cast `::text`.
 */

/** Unit of work. The isolation level is pinned, not inherited from the server default: the
 * per-scope lock plus a fresh snapshot per statement is what makes read-check-write safe. Under
 * REPEATABLE READ the snapshot is taken before the lock wait and two reserves could both pass. */
export const unitOfWork = {
  begin: 'BEGIN ISOLATION LEVEL READ COMMITTED',
  /** $1 lock timeout, $2 statement timeout, $3 idle-in-transaction timeout (Postgres duration
   * strings). Transaction-local, so nothing leaks into the pooled connection. Without them one
   * stuck connection holding a scope lock would queue every later writer and drain the pool. */
  setTimeouts: `SELECT
    set_config('lock_timeout', $1, true),
    set_config('statement_timeout', $2, true),
    set_config('idle_in_transaction_session_timeout', $3, true)`,
  /** For reports: every statement sees the same snapshot, and the database refuses writes. */
  beginSnapshot: 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
  commit: 'COMMIT',
  rollback: 'ROLLBACK',
} as const;

export const ledgerQueries = {
  /** $1 scopes. Distinct lock keys, ascending. Locks must be taken in key order, not scope-name
   * order: two scopes can hash to the same 64-bit key (about 2^-64 per pair, harmless on its own),
   * and an order by name would then no longer be a consistent order and could deadlock. */
  scopeLockKeys: `SELECT key::text AS key
    FROM (SELECT DISTINCT hashtextextended(s, 0) AS key FROM unnest($1::text[]) AS s) AS k
    ORDER BY k.key`,

  /** $1 key (from `scopeLockKeys`). Held until the transaction ends. Shares the single-bigint
   * advisory keyspace with nothing else: the migration lock uses the two-int form. */
  lockKey: 'SELECT pg_advisory_xact_lock($1::bigint)',

  /** $1 key, $2 request hash, $3 txn id. rowCount 1 = claimed, 0 = the key already exists. A
   * concurrent insert of the same key blocks until the other transaction ends. */
  claimIdempotencyKey: `INSERT INTO ledger.idempotency_keys (key, request_hash, txn_id)
    VALUES ($1, $2, $3)
    ON CONFLICT (key) DO NOTHING`,

  /** $1 key. */
  findIdempotencyKey: 'SELECT request_hash, txn_id FROM ledger.idempotency_keys WHERE key = $1',

  /** $1 scopes, $2 currencies (parallel arrays, scopes sorted by the caller). */
  insertScopes: `INSERT INTO ledger.scopes (scope, currency)
    SELECT * FROM unnest($1::text[], $2::text[])
    ON CONFLICT (scope) DO NOTHING`,

  /** $1 scopes, $2 currency. Any row means a touched scope already holds another currency. The
   * database enforces the same rule through the composite foreign key on accounts. */
  findMixedCurrency: 'SELECT 1 FROM ledger.scopes WHERE scope = ANY($1::text[]) AND currency <> $2',

  /** $1 ids, $2 scopes, $3 kinds, $4 currencies (parallel arrays, ids sorted by the caller so two
   * writers lock new rows in the same order). */
  insertAccounts: `INSERT INTO ledger.accounts (id, scope, kind, currency)
    SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[])
    ON CONFLICT (id) DO NOTHING`,

  /** $1 id, $2 kind, $3 claim id. */
  insertTransaction: 'INSERT INTO ledger.transactions (id, kind, claim_id) VALUES ($1, $2, $3)',

  /** $1 txn id, $2 account ids, $3 directions, $4 amounts (parallel arrays). */
  insertEntries: `INSERT INTO ledger.journal_entries (txn_id, account_id, direction, amount_base_units)
    SELECT $1, * FROM unnest($2::text[], $3::text[], $4::bigint[])`,

  /** $1 scope. `total` is text so a large sum cannot lose precision. */
  scopeTotals: `SELECT a.kind, e.direction, sum(e.amount_base_units)::text AS total
    FROM ledger.journal_entries e JOIN ledger.accounts a ON a.id = e.account_id
    WHERE a.scope = $1
    GROUP BY a.kind, e.direction`,

  /** $1 namespace, $2 claim id. The two-int form is a keyspace apart from the single-bigint scope
   * locks, so no scope name (not even "claim:<id>") can share a key with a claim and close a lock
   * cycle. The namespace also differs from the migration lock's. Held until the transaction ends. */
  claimLock: 'SELECT pg_advisory_xact_lock($1::int, hashtext($2))',

  /** $1 claim id, $2 scope, $3 currency, $4 amount (string). rowCount 0 = the id is taken. */
  insertClaim: `INSERT INTO ledger.claims (claim_id, scope, currency, amount_base_units)
    VALUES ($1, $2, $3, $4::bigint)
    ON CONFLICT (claim_id) DO NOTHING`,

  /** $1 claim id. */
  findClaim: `SELECT claim_id::text AS claim_id, scope, currency, amount_base_units::text AS amount
    FROM ledger.claims WHERE claim_id = $1`,

  /** $1 claim id. The current status is the row with the highest seq. */
  latestClaimTransition: `SELECT claim_id::text AS claim_id, seq, from_state, event, to_state,
      receipt_verified, failure_reason
    FROM ledger.claim_transitions WHERE claim_id = $1
    ORDER BY seq DESC LIMIT 1`,

  /** $1 claim id, $2 seq, $3 from, $4 event, $5 to, $6 receipt verified, $7 failure reason. */
  insertClaimTransition: `INSERT INTO ledger.claim_transitions
      (claim_id, seq, from_state, event, to_state, receipt_verified, failure_reason)
    VALUES ($1, $2, $3, $4, $5, $6, $7)`,

  /** $1 claim id. Cumulative debits and credits on `reserved` accounts across the claim's
   * postings (not only the net: a re-reserve after an exit must stay visible); text so a large sum
   * cannot lose precision. Sees the caller's own uncommitted entries. */
  claimReservedTotals: `SELECT
      coalesce(sum(e.amount_base_units) FILTER (WHERE e.direction = 'debit'), 0)::text AS debits,
      coalesce(sum(e.amount_base_units) FILTER (WHERE e.direction = 'credit'), 0)::text AS credits
    FROM ledger.journal_entries e
    JOIN ledger.transactions t ON t.id = e.txn_id
    JOIN ledger.accounts a ON a.id = e.account_id
    WHERE t.claim_id = $1 AND a.kind = 'reserved'`,

  /** $1 claim id. Cumulative debits and credits on `released` accounts across the claim's
   * postings. Debits are the money released; credits are refunds, so the L1 refund guard reads
   * `debits - credits >= 0` from this. */
  claimReleasedTotals: `SELECT
      coalesce(sum(e.amount_base_units) FILTER (WHERE e.direction = 'debit'), 0)::text AS debits,
      coalesce(sum(e.amount_base_units) FILTER (WHERE e.direction = 'credit'), 0)::text AS credits
    FROM ledger.journal_entries e
    JOIN ledger.transactions t ON t.id = e.txn_id
    JOIN ledger.accounts a ON a.id = e.account_id
    WHERE t.claim_id = $1 AND a.kind = 'released'`,

  /** $1 claim id. Everything ever booked as an FX difference for the claim. */
  claimFxTotals: `SELECT
      coalesce(sum(e.amount_base_units) FILTER (WHERE e.direction = 'debit'), 0)::text AS debits,
      coalesce(sum(e.amount_base_units) FILTER (WHERE e.direction = 'credit'), 0)::text AS credits
    FROM ledger.journal_entries e
    JOIN ledger.transactions t ON t.id = e.txn_id
    JOIN ledger.accounts a ON a.id = e.account_id
    WHERE t.claim_id = $1 AND a.kind = 'fx_adjustment'`,

  /** $1 claim id, $2 partner payout id, $3 reason, $4 refund txn id. */
  insertPostSettlementAdjustment: `INSERT INTO ledger.post_settlement_adjustments
      (id, claim_id, partner_payout_id, reason, refund_txn_id)
    VALUES ($1, $2, $3, $4, $5)`,

  /** $1 claim id, $2 partner payout id. */
  findPostSettlementAdjustment: `SELECT id::text AS id, claim_id::text AS claim_id, partner_payout_id, reason,
      refund_txn_id::text AS refund_txn_id, created_at::text AS created_at
    FROM ledger.post_settlement_adjustments
    WHERE claim_id = $1 AND partner_payout_id = $2`,

  /** $1 claim id. */
  listPostSettlementAdjustments: `SELECT id::text AS id, claim_id::text AS claim_id, partner_payout_id, reason,
      refund_txn_id::text AS refund_txn_id, created_at::text AS created_at
    FROM ledger.post_settlement_adjustments
    WHERE claim_id = $1 ORDER BY created_at, id`,

  /** $1 claim id. */
  findFxTerms: `SELECT policy_id, policy_version, band_bps, hold_ttl_ms::text AS hold_ttl_ms
    FROM ledger.claim_fx_terms WHERE claim_id = $1`,

  /** $1 claim id, $2 policy id, $3 policy version, $4 band bps, $5 hold TTL ms. */
  insertFxTerms: `INSERT INTO ledger.claim_fx_terms
      (claim_id, policy_id, policy_version, band_bps, hold_ttl_ms)
    VALUES ($1, $2, $3, $4, $5::bigint)`,

  /** $1 claim id, $2 seq, $3 rate (string), $4 idempotency key (null for seq 1). */
  insertConfirmedRate: `INSERT INTO ledger.claim_confirmed_rates
      (claim_id, seq, rate_paise_per_usdc, idempotency_key)
    VALUES ($1, $2, $3::bigint, $4)`,

  /** $1 claim id. */
  listConfirmedRates: `SELECT seq, rate_paise_per_usdc::text AS rate, idempotency_key
    FROM ledger.claim_confirmed_rates WHERE claim_id = $1 ORDER BY seq`,

  /** $1 quote id. */
  findQuote: `SELECT claim_id::text AS claim_id, quote_id, rate_paise_per_usdc::text AS rate,
      target_paise::text AS target_paise, quote_created_at_ms::text AS created_at_ms,
      quote_expires_at_ms::text AS expires_at_ms
    FROM ledger.claim_quotes WHERE quote_id = $1`,

  /** $1 claim id, $2 quote id, $3 rate, $4 target paise, $5 created ms, $6 expires ms.
   * rowCount 0 = the quote id is taken; a concurrent insert of it blocks until that one ends. */
  insertQuote: `INSERT INTO ledger.claim_quotes
      (claim_id, quote_id, rate_paise_per_usdc, target_paise, quote_created_at_ms,
       quote_expires_at_ms)
    VALUES ($1, $2, $3::bigint, $4::bigint, $5::bigint, $6::bigint)
    ON CONFLICT (quote_id) DO NOTHING`,

  /** $1 claim id. */
  listQuotes: `SELECT claim_id::text AS claim_id, quote_id, rate_paise_per_usdc::text AS rate,
      target_paise::text AS target_paise, quote_created_at_ms::text AS created_at_ms,
      quote_expires_at_ms::text AS expires_at_ms
    FROM ledger.claim_quotes WHERE claim_id = $1 ORDER BY bind_seq`,

  /** $1 from, $2 to (unix ms, `[from, to)`): claims settled or refunded then. Postgres multiplies
   * an interval as a double, which holds whole microseconds exactly until about the year 2255, so
   * the edges are exact. */
  claimIdsPostedBetween: `SELECT DISTINCT claim_id::text AS claim_id
    FROM ledger.transactions
    WHERE kind IN ('settle', 'refund') AND claim_id IS NOT NULL
      AND created_at >= timestamptz 'epoch' + $1::bigint * interval '1 millisecond'
      AND created_at < timestamptz 'epoch' + $2::bigint * interval '1 millisecond'`,

  /** $1 claim ids. */
  findClaims: `SELECT claim_id::text AS claim_id, scope, currency, amount_base_units::text AS amount
    FROM ledger.claims WHERE claim_id = ANY($1::uuid[]) ORDER BY claim_id`,

  /** $1 claim ids. The highest-`seq` row of each. */
  latestClaimTransitions: `SELECT DISTINCT ON (claim_id) claim_id::text AS claim_id, seq,
      from_state, event, to_state, receipt_verified, failure_reason
    FROM ledger.claim_transitions WHERE claim_id = ANY($1::uuid[])
    ORDER BY claim_id, seq DESC`,

  /** The database clock, unix ms. */
  readClock: 'SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS now_ms',

  /** $1 claim ids. `to_state` is null before the first move. `since_ms` is the start of the unbroken
   * run in the newest state, so a repeated row cannot make an old claim look fresh. A hold counts
   * from the first one, and only a claim in `fx_hold` with FX terms has an end. */
  claimTimes: `SELECT c.claim_id::text AS claim_id, latest.to_state,
      floor(extract(epoch FROM coalesce(run.since, c.created_at)) * 1000)::bigint::text AS since_ms,
      CASE WHEN latest.to_state = 'fx_hold' THEN (
        SELECT (floor(extract(epoch FROM min(h.created_at)) * 1000)::bigint + f.hold_ttl_ms)::text
        FROM ledger.claim_transitions h
        WHERE h.claim_id = c.claim_id AND h.to_state = 'fx_hold'
      ) END AS hold_ends_at_ms
    FROM ledger.claims c
    LEFT JOIN ledger.claim_fx_terms f ON f.claim_id = c.claim_id
    LEFT JOIN LATERAL (
      SELECT t.to_state FROM ledger.claim_transitions t
      WHERE t.claim_id = c.claim_id ORDER BY t.seq DESC LIMIT 1
    ) AS latest ON true
    LEFT JOIN LATERAL (
      SELECT min(r.created_at) AS since FROM ledger.claim_transitions r
      WHERE r.claim_id = c.claim_id AND r.seq > coalesce((
        SELECT max(o.seq) FROM ledger.claim_transitions o
        WHERE o.claim_id = c.claim_id AND o.to_state <> latest.to_state), 0)
    ) AS run ON true
    WHERE c.claim_id = ANY($1::uuid[]) ORDER BY c.claim_id`,

  /** $1 claim ids. Whether a reserve was ever posted and whether a refund was booked. A claim with
   * no postings has no row. */
  claimReserveAndRefund: `SELECT t.claim_id::text AS claim_id,
      bool_or(a.kind = 'reserved' AND e.direction = 'debit') AS has_reserve,
      bool_or(t.kind = 'refund') AS refunded
    FROM ledger.transactions t
    JOIN ledger.journal_entries e ON e.txn_id = t.id
    JOIN ledger.accounts a ON a.id = e.account_id
    WHERE t.claim_id = ANY($1::uuid[])
    GROUP BY t.claim_id`,

  /** $1 scope pattern. Every claim of those scopes: what of it is set aside now, when something
   * first was, and when a `release` last gave some back. One row per claim, postings or none. */
  claimsByScope: `SELECT c.claim_id::text AS claim_id,
      floor(extract(epoch FROM c.created_at) * 1000)::bigint::text AS opened_at,
      (coalesce(sum(e.amount_base_units) FILTER (WHERE a.kind = 'reserved' AND e.direction = 'debit'), 0)
        - coalesce(sum(e.amount_base_units) FILTER (WHERE a.kind = 'reserved' AND e.direction = 'credit'), 0)
      )::text AS reserve,
      floor(extract(epoch FROM min(t.created_at)
        FILTER (WHERE a.kind = 'reserved' AND e.direction = 'debit')) * 1000)::bigint::text AS reserved_at,
      floor(extract(epoch FROM max(t.created_at) FILTER (WHERE t.kind = 'release')) * 1000)::bigint::text
        AS returned_at
    FROM ledger.claims c
    LEFT JOIN ledger.transactions t ON t.claim_id = c.claim_id
    LEFT JOIN ledger.journal_entries e ON e.txn_id = t.id
    LEFT JOIN ledger.accounts a ON a.id = e.account_id
    WHERE c.scope ~ $1
    GROUP BY c.claim_id ORDER BY c.claim_id`,

  /** $1 claim ids. The idempotency key carries the partner payout id. LEFT JOIN: a posting
   * without a key must reach the row parser and fail, not disappear. */
  claimPayoutPostings: `SELECT t.claim_id::text AS claim_id, t.kind, k.key,
      floor(extract(epoch FROM t.created_at) * 1000)::bigint::text AS booked_at
    FROM ledger.transactions t LEFT JOIN ledger.idempotency_keys k ON k.txn_id = t.id
    WHERE t.claim_id = ANY($1::uuid[]) AND t.kind IN ('settle', 'refund')
    ORDER BY t.created_at, k.key`,
} as const;

/** Migrations own their transaction statements, so changing the ledger's isolation level above
 * never silently changes how DDL runs. */
export const migrationQueries = {
  begin: 'BEGIN',
  commit: 'COMMIT',
  rollback: 'ROLLBACK',
  /** $1 timeout. Transaction-local: an ALTER waiting for its exclusive lock queues every writer
   * behind it, so it must give up quickly instead. */
  setLockTimeout: "SELECT set_config('lock_timeout', $1, true)",
  /** $1 timeout. Session-level, for the steps before the per-file transactions: waiting for the
   * migration lock and creating the bookkeeping table. Without it a second migrator (a CI retry,
   * a script run twice) would wait forever. Reset before the client goes back to the pool. */
  setSessionLockTimeout: "SELECT set_config('lock_timeout', $1, false)",
  resetLockTimeout: 'RESET lock_timeout',
  /** $1 namespace, $2 key. The two-int form is a separate keyspace from the single-bigint locks
   * the ledger takes per scope. Session-level, so it needs a direct (non-pooled) connection. */
  lock: 'SELECT pg_advisory_lock($1::int, $2::int)',
  unlock: 'SELECT pg_advisory_unlock($1::int, $2::int)',
  /** Schema-qualified: a package's schema can be named like the database user, as `vault` is, and
   * `"$user"` comes first in the default search path. A second table there would rerun everything. */
  createTable: `CREATE TABLE IF NOT EXISTS public.schema_migrations (
    name text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now())`,
  listApplied: 'SELECT name FROM public.schema_migrations',
  /** $1 file name. */
  record: 'INSERT INTO public.schema_migrations (name) VALUES ($1)',
} as const;

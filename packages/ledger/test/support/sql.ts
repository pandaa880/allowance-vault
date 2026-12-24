/**
 * Test-only SQL, as named constants, the same rule as `src/infrastructure/pg/queries.ts`.
 * Anything the application itself runs is NOT repeated here: tests use the production constants
 * (`ledgerQueries`, `migrationQueries`, `unitOfWork`) so the guards are proven against the exact
 * statements the app sends. What is left is inspection (reading catalogs and settings) and the
 * attacks the guards must stop.
 */

/** Reads the tests make to check an outcome. */
export const inspect = {
  /** $1 claim id. When the claim and each of its moves were written, unix ms, oldest first. */
  claimTimeline: `SELECT 'created' AS to_state,
      floor(extract(epoch FROM created_at) * 1000)::bigint::text AS at, 0 AS seq
    FROM ledger.claims WHERE claim_id = $1
    UNION ALL SELECT to_state, floor(extract(epoch FROM created_at) * 1000)::bigint::text, seq
    FROM ledger.claim_transitions WHERE claim_id = $1 ORDER BY seq`,
  /** $1 claim id. A second `payout_unknown` row, which `transition()` itself never writes. */
  repeatUnknown: `INSERT INTO ledger.claim_transitions (claim_id, seq, from_state, event, to_state)
    SELECT claim_id, max(seq) + 1, 'payout_unknown', 'submit_unknown', 'payout_unknown'
    FROM ledger.claim_transitions WHERE claim_id = $1 GROUP BY claim_id`,
  /** $1 scope. */
  journalRowsInScope: `SELECT count(*)::int AS n
    FROM ledger.journal_entries e JOIN ledger.accounts a ON a.id = e.account_id
    WHERE a.scope = $1`,
  /** $1 key. */
  keyRows: 'SELECT count(*)::int AS n FROM ledger.idempotency_keys WHERE key = $1',
  /** $1 claim id. */
  claimTransitionRows:
    'SELECT count(*)::int AS n FROM ledger.claim_transitions WHERE claim_id = $1',
  /** $1 claim id, $2 transaction kind. */
  claimTxnRows:
    'SELECT count(*)::int AS n FROM ledger.transactions WHERE claim_id = $1 AND kind = $2',
  /** $1 scope: entries on the scope's `restored` account. */
  restoredEntriesInScope: `SELECT count(*)::int AS n
    FROM ledger.journal_entries e JOIN ledger.accounts a ON a.id = e.account_id
    WHERE a.scope = $1 AND a.kind = 'restored'`,
  /** $1 scope: entries on the scope's `fx_adjustment` account. */
  fxEntriesInScope: `SELECT count(*)::int AS n
    FROM ledger.journal_entries e JOIN ledger.accounts a ON a.id = e.account_id
    WHERE a.scope = $1 AND a.kind = 'fx_adjustment'`,
  /** $1 scopes (text[]): transactions touching them whose debits differ from their credits. */
  unbalancedTxns: `SELECT e.txn_id::text AS txn_id
    FROM ledger.journal_entries e JOIN ledger.accounts a ON a.id = e.account_id
    WHERE e.txn_id IN (
      SELECT e2.txn_id FROM ledger.journal_entries e2 JOIN ledger.accounts a2 ON a2.id = e2.account_id
      WHERE a2.scope = ANY($1::text[]))
    GROUP BY e.txn_id
    HAVING sum(CASE WHEN e.direction = 'debit' THEN e.amount_base_units ELSE -e.amount_base_units END) <> 0`,
  /** $1 constraint name in schema ledger. */
  constraintDef: `SELECT pg_get_constraintdef(c.oid) AS def
    FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE n.nspname = 'ledger' AND c.conname = $1`,
  ledgerTables: `SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'ledger' ORDER BY 1`,
  ledgerTriggers: `SELECT t.tgname
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'ledger' AND NOT t.tgisinternal ORDER BY 1`,
  ledgerFunctions: `SELECT p.proname, p.proconfig
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'ledger' ORDER BY 1`,
  /** Grants of TEMPORARY to PUBLIC (grantee 0) on the current database. */
  publicTempGrants: `SELECT count(*)::int AS n FROM pg_database d, aclexplode(d.datacl) a
    WHERE d.datname = current_database() AND a.grantee = 0 AND a.privilege_type = 'TEMPORARY'`,
  timeouts: `SELECT current_setting('lock_timeout') AS lock,
    current_setting('statement_timeout') AS statement,
    current_setting('idle_in_transaction_session_timeout') AS idle`,
  isolation: "SELECT current_setting('transaction_isolation') AS level",
  lockTimeout: "SELECT current_setting('lock_timeout') AS t",
  /** $1 lock key. Never waits: true when the lock was free (and is now held until commit). */
  tryXactLock: 'SELECT pg_try_advisory_xact_lock($1::bigint) AS free',
  /** $1 namespace, $2 key: the two-int form the migration lock uses. */
  tryMigrationLock: 'SELECT pg_try_advisory_lock($1::int, $2::int) AS free',
  unlockAll: 'SELECT pg_advisory_unlock_all()',
} as const;

/**
 * The world's transactions, found by claim, by account scope, or by idempotency key (`$3`, text[]:
 * every key the run can have used, so the lookup stays on the primary key).
 */
const worldTxns = `WITH txns AS (
    SELECT id FROM ledger.transactions WHERE claim_id = ANY($2::uuid[])
    UNION
    SELECT e.txn_id FROM ledger.journal_entries e JOIN ledger.accounts a ON a.id = e.account_id
    WHERE a.scope = ANY($1::text[])
    UNION
    SELECT txn_id FROM ledger.idempotency_keys WHERE key = ANY($3::text[]))`;

/**
 * Reads for the command-sequence properties. A "world" is the scopes (`$1`, text[]) and claims
 * (`$2`, uuid[]) one run owns; other test files write to the same database in parallel.
 */
export const world = {
  /**
   * Every ledger row the world owns, as `table row-as-json`, so "no row changed" is a set
   * comparison. `$3` is the LIKE pattern of the run's own idempotency keys.
   */
  rows: `${worldTxns}
    SELECT 'scopes ' || to_jsonb(r)::text AS row FROM ledger.scopes r WHERE r.scope = ANY($1::text[])
    UNION ALL SELECT 'accounts ' || to_jsonb(r)::text FROM ledger.accounts r
      WHERE r.scope = ANY($1::text[])
    UNION ALL SELECT 'transactions ' || to_jsonb(r)::text FROM ledger.transactions r
      WHERE r.id IN (SELECT id FROM txns)
    UNION ALL SELECT 'journal_entries ' || to_jsonb(r)::text FROM ledger.journal_entries r
      WHERE r.txn_id IN (SELECT id FROM txns)
    UNION ALL SELECT 'idempotency_keys ' || to_jsonb(r)::text FROM ledger.idempotency_keys r
      WHERE r.txn_id IN (SELECT id FROM txns) OR r.key = ANY($3::text[])
    UNION ALL SELECT 'claims ' || to_jsonb(r)::text FROM ledger.claims r
      WHERE r.claim_id = ANY($2::uuid[])
    UNION ALL SELECT 'claim_transitions ' || to_jsonb(r)::text FROM ledger.claim_transitions r
      WHERE r.claim_id = ANY($2::uuid[])
    UNION ALL SELECT 'post_settlement_adjustments ' || to_jsonb(r)::text
      FROM ledger.post_settlement_adjustments r WHERE r.claim_id = ANY($2::uuid[])
    UNION ALL SELECT 'claim_fx_terms ' || to_jsonb(r)::text FROM ledger.claim_fx_terms r
      WHERE r.claim_id = ANY($2::uuid[])
    UNION ALL SELECT 'claim_confirmed_rates ' || to_jsonb(r)::text
      FROM ledger.claim_confirmed_rates r WHERE r.claim_id = ANY($2::uuid[])
    UNION ALL SELECT 'claim_quotes ' || to_jsonb(r)::text FROM ledger.claim_quotes r
      WHERE r.claim_id = ANY($2::uuid[])`,
  /**
   * Every transaction of the world with its idempotency key and entries. Outer joins, so a
   * transaction with no entry or no key still shows up.
   */
  entries: `${worldTxns}
    SELECT t.id::text AS txn_id, t.kind AS txn_kind, t.claim_id::text AS claim_id, k.key,
      a.scope, a.kind AS account, a.currency, e.direction, e.amount_base_units::text AS amount
    FROM ledger.transactions t
    LEFT JOIN ledger.idempotency_keys k ON k.txn_id = t.id
    LEFT JOIN ledger.journal_entries e ON e.txn_id = t.id
    LEFT JOIN ledger.accounts a ON a.id = e.account_id
    WHERE t.id IN (SELECT id FROM txns)`,
  /** $1 claim ids. Each claim's status history, oldest first. */
  transitions: `SELECT claim_id::text AS claim_id, seq, from_state, event, to_state
    FROM ledger.claim_transitions WHERE claim_id = ANY($1::uuid[]) ORDER BY claim_id, seq`,
} as const;

/** Statements the guards must reject or survive. Each is a test case of its own. */
export const attacks = {
  /** Every way to change or erase history, on every ledger table. */
  mutations: [
    'UPDATE ledger.journal_entries SET amount_base_units = 1',
    'DELETE FROM ledger.journal_entries',
    'TRUNCATE ledger.journal_entries',
    'UPDATE ledger.transactions SET kind = kind',
    'DELETE FROM ledger.transactions',
    'TRUNCATE ledger.transactions CASCADE',
    "UPDATE ledger.idempotency_keys SET request_hash = 'x'",
    'DELETE FROM ledger.idempotency_keys',
    'TRUNCATE ledger.idempotency_keys',
    "UPDATE ledger.accounts SET kind = 'authorized' WHERE kind = 'reserved'",
    'DELETE FROM ledger.accounts',
    'TRUNCATE ledger.accounts CASCADE',
    "UPDATE ledger.scopes SET currency = 'INR'",
    'DELETE FROM ledger.scopes',
    'TRUNCATE ledger.scopes CASCADE',
    'UPDATE ledger.claims SET amount_base_units = 1',
    'DELETE FROM ledger.claims',
    'TRUNCATE ledger.claims CASCADE',
    "UPDATE ledger.claim_transitions SET to_state = 'settled'",
    'DELETE FROM ledger.claim_transitions',
    'TRUNCATE ledger.claim_transitions',
    "UPDATE ledger.post_settlement_adjustments SET reason = 'other'",
    'DELETE FROM ledger.post_settlement_adjustments',
    'TRUNCATE ledger.post_settlement_adjustments',
    'UPDATE ledger.claim_fx_terms SET band_bps = 0',
    'DELETE FROM ledger.claim_fx_terms',
    'TRUNCATE ledger.claim_fx_terms CASCADE',
    'UPDATE ledger.claim_confirmed_rates SET rate_paise_per_usdc = 1',
    'DELETE FROM ledger.claim_confirmed_rates',
    'TRUNCATE ledger.claim_confirmed_rates',
    'UPDATE ledger.claim_quotes SET target_paise = 1',
    'DELETE FROM ledger.claim_quotes',
    'TRUNCATE ledger.claim_quotes',
  ],
  /**
   * Every ledger table in one statement, all or nothing, never waiting. Taken before a mutation
   * attack so a `TRUNCATE ... CASCADE` never waits for one table while holding another (see
   * `attackWithTablesLocked`). The schema-agreement of this list is checked by a test.
   */
  lockLedgerTablesNowait: `LOCK TABLE ledger.scopes, ledger.accounts, ledger.transactions,
    ledger.journal_entries, ledger.idempotency_keys, ledger.claims, ledger.claim_transitions,
    ledger.post_settlement_adjustments, ledger.claim_fx_terms, ledger.claim_confirmed_rates,
    ledger.claim_quotes
    IN ACCESS EXCLUSIVE MODE NOWAIT`,
  /** Switches ordinary triggers off for this session (superuser only). */
  replicaModeOn: 'SET session_replication_role = replica',
  replicaModeOff: 'RESET session_replication_role',
  /** A temporary table that would shadow ledger.transactions for an unqualified name. */
  shadowTransactions: 'CREATE TEMP TABLE transactions (id uuid, created_xid xid8)',
  /** $1 txn id: claims "this database transaction created it". */
  forgeCreatedByMe: 'INSERT INTO pg_temp.transactions VALUES ($1, pg_current_xact_id())',
} as const;

/** Identifiers cannot be bound parameters, so only generated, checked names are accepted. */
const safeName = (name: string): string => {
  if (!/^[a-z0-9_]{1,63}$/.test(name)) throw new Error(`unsafe database name: ${name}`);
  return name;
};

export const admin = {
  createDatabase: (name: string): string => `CREATE DATABASE ${safeName(name)}`,
  /** No `WITH (FORCE)`: `pool.end()` resolves before its backends have exited, and killing one
   * then surfaces as an unhandled 57P01. A plain drop waits a few seconds for them, and still
   * fails loudly if a connection was leaked. */
  dropDatabase: (name: string): string => `DROP DATABASE ${safeName(name)}`,
} as const;

/** Postgres error code for a CHECK constraint violation. */
export const CHECK_VIOLATION = '23514';
/** Postgres error code for a unique or primary key violation. */
export const UNIQUE_VIOLATION = '23505';
/** Postgres error code for a foreign key violation. */
export const FOREIGN_KEY_VIOLATION = '23503';
/** A request hash the schema accepts (64 lowercase hex characters). */
export const VALID_HASH = 'a'.repeat(64);
/** The migration lock, as `[namespace, key]`. */
export const MIGRATION_LOCK = [7265, 1] as const;

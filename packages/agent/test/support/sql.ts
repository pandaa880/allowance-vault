/**
 * Test-only SQL: inspection and the attacks the guards must stop. Statements the application runs
 * are not repeated here; tests use the production constants.
 */

export const inspect = {
  backendPid: 'SELECT pg_backend_pid() AS pid',
  /** $1 backend pid: locks it is waiting for. */
  waitingLocks: 'SELECT count(*)::int AS n FROM pg_locks WHERE pid = $1 AND NOT granted',
  /** $1 namespace, $2 sender id: sessions waiting for that sender's lock. */
  senderLockWaiters: `SELECT count(*)::int AS n FROM pg_locks
    WHERE locktype = 'advisory' AND NOT granted AND classid = $1::int::oid
      AND objid = hashtext($2)::oid
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
  isolation: "SELECT current_setting('transaction_isolation') AS level",
  timeouts: `SELECT current_setting('lock_timeout') AS lock,
    current_setting('statement_timeout') AS statement`,
  attemptResponse: 'SELECT response FROM agent.model_attempts WHERE proposal_id = $1',
  nowMs: 'SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS now',
  /** $1 proposal id. */
  states: 'SELECT seq, state FROM agent.decisions WHERE proposal_id = $1 ORDER BY seq',
  /** $1 sender id: rows of this sender in every table. */
  senderRows: `SELECT
      (SELECT count(*) FROM agent.proposals WHERE sender_id = $1)::int AS proposals,
      (SELECT count(*) FROM agent.member_versions WHERE sender_id = $1)::int AS members,
      (SELECT count(*) FROM agent.policy_versions WHERE sender_id = $1)::int AS policies,
      (SELECT count(*) FROM agent.decisions d JOIN agent.proposals p USING (proposal_id)
        WHERE p.sender_id = $1)::int AS decisions,
      (SELECT count(*) FROM agent.model_attempts a JOIN agent.proposals p USING (proposal_id)
        WHERE p.sender_id = $1)::int AS attempts`,
  /** $1 sender id: everything a read of the claim list could have written, both schemas. */
  senderWrites: `SELECT
      (SELECT count(*) FROM agent.proposals WHERE sender_id = $1)::int AS proposals,
      (SELECT count(*) FROM agent.decisions d JOIN agent.proposals p USING (proposal_id)
        WHERE p.sender_id = $1)::int AS decisions,
      (SELECT count(*) FROM ledger.claims WHERE scope LIKE $1 || ':%')::int AS claims,
      (SELECT count(*) FROM ledger.claim_transitions t JOIN ledger.claims c USING (claim_id)
        WHERE c.scope LIKE $1 || ':%')::int AS transitions,
      (SELECT count(*) FROM ledger.transactions t JOIN ledger.claims c USING (claim_id)
        WHERE c.scope LIKE $1 || ':%')::int AS postings`,
  /** $1 constraint name in schema agent. */
  constraintDef: `SELECT pg_get_constraintdef(c.oid) AS def
    FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE n.nspname = 'agent' AND c.conname = $1`,
  finalIndexDef: `SELECT indexdef AS def FROM pg_indexes
    WHERE schemaname = 'agent' AND indexname = 'decisions_one_final_uq'`,
  guardSource: `SELECT p.prosrc AS def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'agent' AND p.proname = 'guard_decision_insert'`,
  agentTables: `SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'agent' ORDER BY 1`,
  agentFunctions: `SELECT p.proname, p.proconfig
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'agent'`,
} as const;

export const attacks = {
  verbs: ['UPDATE', 'DELETE', 'TRUNCATE'],
  /** Every way to change or erase history, on every agent table. */
  mutations: [
    'UPDATE agent.member_versions SET removed = true',
    'DELETE FROM agent.member_versions',
    'TRUNCATE agent.member_versions',
    'UPDATE agent.policy_versions SET version = version',
    'DELETE FROM agent.policy_versions',
    'TRUNCATE agent.policy_versions',
    'UPDATE agent.proposals SET amount = 1',
    'DELETE FROM agent.proposals',
    'TRUNCATE agent.proposals CASCADE',
    'UPDATE agent.model_attempts SET model_id = model_id',
    'DELETE FROM agent.model_attempts',
    'TRUNCATE agent.model_attempts',
    "UPDATE agent.decisions SET state = 'awaiting_approval'",
    'DELETE FROM agent.decisions',
    'TRUNCATE agent.decisions',
  ],
  /** All at once and never waiting, so an attack cannot deadlock with a parallel test file. */
  lockAgentTablesNowait: `LOCK TABLE agent.member_versions, agent.policy_versions, agent.proposals,
    agent.model_attempts, agent.decisions IN ACCESS EXCLUSIVE MODE NOWAIT`,
  replicaModeOn: 'SET session_replication_role = replica',
  replicaModeOff: 'RESET session_replication_role',
  beginRepeatableRead: 'BEGIN ISOLATION LEVEL REPEATABLE READ',
  /** A statement that fails, leaving the transaction aborted. */
  failingStatement: 'SELECT 1 / 0',
  /** $1 sender, $2 policy JSON, stored past the application's checks. */
  rawPolicy: `INSERT INTO agent.policy_versions (sender_id, version, policy) VALUES ($1, 1, $2::jsonb)`,
} as const;

/** Identifiers cannot be bound parameters, so only generated, checked names are accepted. */
const safeName = (name: string): string => {
  if (!/^[a-z0-9_]{1,63}$/.test(name)) throw new Error(`unsafe database name: ${name}`);
  return name;
};

export const admin = {
  createDatabase: (name: string): string => `CREATE DATABASE ${safeName(name)}`,
  dropDatabase: (name: string): string => `DROP DATABASE ${safeName(name)}`,
} as const;

export const CHECK_VIOLATION = '23514';
export const UNIQUE_VIOLATION = '23505';
export const LOCK_NOT_AVAILABLE = '55P03';

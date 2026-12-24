/**
 * Every SQL statement the agent package runs. Parameters are always bound; tables are always named
 * with their schema. Money and rates go in as strings and come out cast `::text`.
 */

export const unitOfWork = {
  /** Pinned: under a higher level the snapshot would be taken before the lock was granted. */
  begin: 'BEGIN ISOLATION LEVEL READ COMMITTED',
  /** $1 lock, $2 statement, $3 idle-in-transaction timeout. Transaction-local. */
  setTimeouts: `SELECT
    set_config('lock_timeout', $1, true),
    set_config('statement_timeout', $2, true),
    set_config('idle_in_transaction_session_timeout', $3, true)`,
  /** $1 namespace, $2 sender id. Held until the transaction ends. */
  senderLock: 'SELECT pg_advisory_xact_lock($1::int, hashtext($2))',
  commit: 'COMMIT',
  rollback: 'ROLLBACK',
} as const;

const unixMs = (column: string): string =>
  `floor(extract(epoch FROM ${column}) * 1000)::bigint::text`;

/** Decision `d` as one JSON value. */
const decisionJson = `jsonb_build_object(
        'decision_id', d.decision_id, 'proposal_id', d.proposal_id, 'seq', d.seq,
        'state', d.state, 'verdict', d.verdict, 'reasons', d.reasons,
        'recipient_id', d.recipient_id, 'recipient_name', d.recipient_name, 'route', d.route,
        'period', d.period, 'scope', d.scope, 'policy_hash', d.policy_hash,
        'policy_version', d.policy_version, 'rate', d.rate_paise_per_usdc::text,
        'claim_id', d.claim_id, 'approved_decision_id', d.approved_decision_id, 'facts', d.facts, 'decided_at_ms', ${unixMs('d.decided_at')})`;

/** Proposal `p` with its newest decision, as one JSON value. */
const proposalJson = `jsonb_build_object(
    'proposal_id', p.proposal_id, 'request_id', p.request_id, 'request_hash', p.request_hash,
    'kind', p.kind, 'message', p.message, 'route', p.route, 'payment_id', p.payment_id,
    'amount', p.amount::text,
    'created_at_ms', ${unixMs('p.created_at')}, 'deadline_at_ms', ${unixMs('p.deadline_at')},
    'first_decided_at_ms', (SELECT ${unixMs('f.decided_at')}
      FROM agent.decisions f WHERE f.proposal_id = p.proposal_id AND f.seq = 1),
    'decision', (SELECT ${decisionJson}
      FROM agent.decisions d WHERE d.proposal_id = p.proposal_id ORDER BY d.seq DESC LIMIT 1))`;

export const agentQueries = {
  /** $1 proposal id, $2 sender, $3 request id, $4 hash, $5 kind, $6 message, $7 route,
   * $8 payment id, $9 amount, $10 deadline ms from now. rowCount 0 = the request id is taken. */
  insertProposal: `INSERT INTO agent.proposals (proposal_id, sender_id, request_id, request_hash,
      kind, message, route, payment_id, amount, created_at, deadline_at)
    SELECT $1::uuid, $2, $3, $4, $5, $6, $7, $8::uuid, $9::bigint, t,
      t + $10::bigint * interval '1 millisecond'
    FROM (SELECT clock_timestamp() AS t) AS clock
    ON CONFLICT (sender_id, request_id) DO NOTHING`,

  /** $1 sender, $2 request id. */
  findProposal: `SELECT ${proposalJson} AS proposal
    FROM agent.proposals p WHERE p.sender_id = $1 AND p.request_id = $2`,

  /** $1 proposal id, $2 sender, $3 attempt, $4 model id, $5 outcome, $6 response.
   * rowCount 0 = not this sender's proposal. */
  insertModelAttempt: `INSERT INTO agent.model_attempts
      (proposal_id, attempt, model_id, outcome, response)
    SELECT p.proposal_id, $3::integer, $4, $5, $6
    FROM agent.proposals p WHERE p.proposal_id = $1 AND p.sender_id = $2`,

  /** $1 proposal id. */
  nextDecisionSeq: `SELECT coalesce(max(seq), 0) + 1 AS seq
    FROM agent.decisions WHERE proposal_id = $1`,

  /** Parameters from `decisionParams`. rowCount 0 = not this sender's proposal. */
  insertDecision: `INSERT INTO agent.decisions (proposal_id, decision_id, seq, state, verdict,
      reasons, recipient_id, recipient_name, route, period, scope, policy_hash, policy_version,
      rate_paise_per_usdc, claim_id, facts, decided_at, approved_decision_id)
    SELECT p.proposal_id, $3::uuid, $4::integer, $5, $6, $7::text[], $8::uuid, $9, $10, $11, $12,
      $13, $14::integer, $15::bigint, $16::uuid, $17::jsonb,
      timestamptz 'epoch' + $18::bigint * interval '1 millisecond', $19::uuid
    FROM agent.proposals p WHERE p.proposal_id = $1 AND p.sender_id = $2`,

  listSenderIds: `SELECT sender_id FROM agent.proposals
    UNION SELECT sender_id FROM agent.policy_versions ORDER BY sender_id`,

  /** $1 sender. One statement, so everything shares one snapshot and one clock reading. */
  readSnapshot: `SELECT jsonb_build_object(
    'now', ${unixMs('clock_timestamp()')},
    'members', (SELECT coalesce(jsonb_agg(jsonb_build_object('member_id', m.member_id,
          'first_name', m.first_name, 'aliases', m.aliases, 'removed', m.removed)
        ORDER BY m.member_id, m.version), '[]')
      FROM agent.member_versions m WHERE m.sender_id = $1),
    'policy', (SELECT jsonb_build_object('version', v.version, 'policy', v.policy,
          'first_saved_at_ms', (SELECT ${unixMs('o.created_at')}
            FROM agent.policy_versions o WHERE o.sender_id = $1 AND o.version = 1))
      FROM agent.policy_versions v WHERE v.sender_id = $1 ORDER BY v.version DESC LIMIT 1),
    'proposals', (SELECT coalesce(jsonb_agg(${proposalJson} ORDER BY p.created_at, p.proposal_id),
        '[]')
      FROM agent.proposals p WHERE p.sender_id = $1)) AS snapshot`,

  /** $1 proposal id, $2 sender. No row when it is not this sender's proposal. */
  readHistory: `SELECT jsonb_build_object(
      'attempts', (SELECT coalesce(jsonb_agg(jsonb_build_object('proposal_id', a.proposal_id,
            'attempt', a.attempt, 'model_id', a.model_id, 'outcome', a.outcome,
            'response', a.response) ORDER BY a.attempt), '[]')
        FROM agent.model_attempts a WHERE a.proposal_id = p.proposal_id),
      'decisions', (SELECT coalesce(jsonb_agg(${decisionJson} ORDER BY d.seq), '[]')
        FROM agent.decisions d WHERE d.proposal_id = p.proposal_id)) AS history
    FROM agent.proposals p WHERE p.proposal_id = $1 AND p.sender_id = $2`,

  /** $1 sender, $2 member id, $3 first name, $4 aliases, $5 removed. */
  insertMemberVersion: `INSERT INTO agent.member_versions
      (sender_id, member_id, version, first_name, aliases, removed)
    SELECT $1, $2::uuid, coalesce(max(version), 0) + 1, $3, $4::text[], $5::boolean
    FROM agent.member_versions WHERE sender_id = $1 AND member_id = $2::uuid`,

  /** $1 sender, $2 policy JSON. */
  insertPolicyVersion: `INSERT INTO agent.policy_versions (sender_id, version, policy)
    SELECT $1, coalesce(max(version), 0) + 1, $2::jsonb
    FROM agent.policy_versions WHERE sender_id = $1
    RETURNING version`,

  /** $1 sender, $2 version. */
  findPolicy: 'SELECT policy FROM agent.policy_versions WHERE sender_id = $1 AND version = $2',
} as const;

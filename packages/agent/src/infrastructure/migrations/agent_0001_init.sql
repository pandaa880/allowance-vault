-- Agent proposals (ADR 0015). Every table is append-only; a proposal's state is its newest
-- decision, and with no decision it is `received`. The database enforces the rules that stop a
-- second payout, so a writer that forgot the sender lock fails loudly instead.
--
-- Unlike the other tables these hold text the parent typed (message, member names). Money and rates
-- are bigint. The file name starts with `agent_` because all packages share one migration record.

CREATE SCHEMA agent;

-- One row per save of a member; the highest version is current, the older ones keep old names.
CREATE TABLE agent.member_versions (
  sender_id  text NOT NULL,
  member_id  uuid NOT NULL,
  version    integer NOT NULL,
  first_name text NOT NULL,
  aliases    text[] NOT NULL,
  removed    boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT member_versions_pkey PRIMARY KEY (sender_id, member_id, version),
  CONSTRAINT member_versions_sender_ck CHECK (sender_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT member_versions_version_ck CHECK (version >= 1),
  -- Blank and control characters only. The application also refuses format and other invisible
  -- characters: Postgres regular expressions cannot express those Unicode properties.
  CONSTRAINT member_versions_first_name_ck CHECK (
    first_name ~ '[^[:space:]]' AND first_name !~ '[[:cntrl:]]' AND char_length(first_name) <= 100),
  CONSTRAINT member_versions_aliases_ck CHECK (
    array_position(aliases, NULL) IS NULL AND '' <> ALL (aliases)
    AND array_to_string(aliases, '') !~ '[[:cntrl:]]')
);

CREATE TABLE agent.policy_versions (
  sender_id  text NOT NULL,
  version    integer NOT NULL,
  policy     jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT policy_versions_pkey PRIMARY KEY (sender_id, version),
  CONSTRAINT policy_versions_sender_ck CHECK (sender_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT policy_versions_version_ck CHECK (version >= 1),
  CONSTRAINT policy_versions_policy_ck CHECK (jsonb_typeof(policy) = 'object')
);

CREATE TABLE agent.proposals (
  proposal_id  uuid NOT NULL,
  sender_id    text NOT NULL,
  request_id   text NOT NULL,
  request_hash text NOT NULL,
  kind         text NOT NULL,
  message      text,
  route        text,
  payment_id   uuid,
  amount       bigint NOT NULL,
  created_at   timestamptz NOT NULL,
  deadline_at  timestamptz NOT NULL,
  CONSTRAINT proposals_pkey PRIMARY KEY (proposal_id),
  CONSTRAINT proposals_sender_request_uq UNIQUE (sender_id, request_id),
  CONSTRAINT proposals_sender_ck CHECK (sender_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT proposals_request_id_ck CHECK (request_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT proposals_hash_ck CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT proposals_kind_ck CHECK (kind IN ('message', 'repeat')),
  CONSTRAINT proposals_route_ck CHECK (route IN ('WALLET', 'PARTNER')),
  CONSTRAINT proposals_amount_ck CHECK (amount > 0),
  CONSTRAINT proposals_message_ck CHECK (char_length(message) BETWEEN 1 AND 500),
  CONSTRAINT proposals_deadline_ck CHECK (deadline_at > created_at),
  -- A repeat copies recipient and route from our own record, so it may carry neither.
  CONSTRAINT proposals_shape_ck CHECK (CASE kind
    WHEN 'message' THEN message IS NOT NULL AND route IS NOT NULL AND payment_id IS NULL
    ELSE message IS NULL AND route IS NULL AND payment_id IS NOT NULL END)
);

CREATE TABLE agent.model_attempts (
  proposal_id uuid NOT NULL,
  attempt     integer NOT NULL,
  model_id    text NOT NULL,
  outcome     text NOT NULL,
  response    text,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT model_attempts_pkey PRIMARY KEY (proposal_id, attempt),
  CONSTRAINT model_attempts_proposal_fk FOREIGN KEY (proposal_id)
    REFERENCES agent.proposals (proposal_id),
  CONSTRAINT model_attempts_attempt_ck CHECK (attempt BETWEEN 1 AND 2),
  CONSTRAINT model_attempts_outcome_ck CHECK (outcome IN ('valid', 'invalid', 'failed'))
);

CREATE TABLE agent.decisions (
  decision_id         uuid NOT NULL,
  proposal_id         uuid NOT NULL,
  seq                 integer NOT NULL,
  state               text NOT NULL,
  verdict             text,
  reasons             text[] NOT NULL,
  recipient_id        uuid,
  recipient_name      text,
  route               text,
  period              text,
  scope               text,
  policy_hash         text,
  policy_version      integer,
  rate_paise_per_usdc bigint,
  claim_id            uuid,
  facts               jsonb NOT NULL,
  decided_at          timestamptz NOT NULL,
  -- The decision the parent approved: the one right before this `permitted` (the trigger checks).
  approved_decision_id uuid,
  CONSTRAINT decisions_pkey PRIMARY KEY (decision_id),
  CONSTRAINT decisions_proposal_seq_uq UNIQUE (proposal_id, seq),
  CONSTRAINT decisions_claim_uq UNIQUE (claim_id),
  CONSTRAINT decisions_proposal_fk FOREIGN KEY (proposal_id)
    REFERENCES agent.proposals (proposal_id),
  CONSTRAINT decisions_seq_ck CHECK (seq >= 1),
  CONSTRAINT decisions_state_ck CHECK (state IN
    ('awaiting_approval', 'permitted', 'denied', 'closed')),
  CONSTRAINT decisions_verdict_ck CHECK (verdict IN ('auto', 'needs_approval', 'deny')),
  CONSTRAINT decisions_reasons_ck CHECK (reasons <@ ARRAY[
    'model_failure', 'no_current_rate', 'not_a_payout_request', 'over_cap',
    'repeat_source_invalid', 'route_not_available', 'unknown_recipient', 'duplicate',
    'low_confidence', 'model_risk', 'name_check_failed', 'no_earlier_payout',
    'over_payout_limit', 'over_recipient_limit']),
  CONSTRAINT decisions_route_ck CHECK (route IN ('WALLET', 'PARTNER')),
  CONSTRAINT decisions_scope_ck CHECK (scope ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT decisions_policy_hash_ck CHECK (policy_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT decisions_policy_version_ck CHECK (policy_version >= 1),
  CONSTRAINT decisions_rate_ck CHECK (rate_paise_per_usdc > 0),
  CONSTRAINT decisions_facts_ck CHECK (jsonb_typeof(facts) = 'object'),
  CONSTRAINT decisions_recipient_ck CHECK ((recipient_id IS NULL) = (recipient_name IS NULL)),
  CONSTRAINT decisions_verdict_state_ck CHECK (CASE state
    WHEN 'closed' THEN verdict IS NULL
    WHEN 'denied' THEN verdict IS NULL OR verdict = 'deny'
    ELSE verdict IS NOT NULL AND verdict <> 'deny' END),
  CONSTRAINT decisions_approved_ck CHECK (
    (approved_decision_id IS NOT NULL) = (state = 'permitted' AND seq > 1)),
  CONSTRAINT decisions_claim_state_ck CHECK ((state = 'permitted') = (claim_id IS NOT NULL)),
  -- What the payout is started from must be complete.
  CONSTRAINT decisions_permitted_ck CHECK (state <> 'permitted' OR (
    recipient_id IS NOT NULL AND route IS NOT NULL AND period IS NOT NULL
    AND scope IS NOT NULL AND policy_hash IS NOT NULL AND policy_version IS NOT NULL)),
  CONSTRAINT decisions_partner_rate_ck CHECK (
    state <> 'permitted' OR route <> 'PARTNER' OR rate_paise_per_usdc IS NOT NULL)
);

CREATE UNIQUE INDEX decisions_one_final_uq ON agent.decisions (proposal_id)
  WHERE state IN ('permitted', 'denied', 'closed');

-- Locks the proposal row first, so two writers of one proposal take turns even without the sender
-- lock. The next statement then sees what the other one committed (READ COMMITTED). Under a higher
-- isolation level it may not, but then `seq` collides with the unique constraint.
CREATE FUNCTION agent.guard_decision_insert() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  proposal_kind text;
  proposal_route text;
  last_id uuid;
  last_seq integer;
  last_state text;
BEGIN
  -- NO KEY: decisions take turns, while a model attempt's foreign key check is not blocked.
  SELECT kind, route INTO proposal_kind, proposal_route
    FROM agent.proposals WHERE proposal_id = NEW.proposal_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'decision for unknown proposal %', NEW.proposal_id;
  END IF;
  SELECT decision_id, seq, state INTO last_id, last_seq, last_state FROM agent.decisions
    WHERE proposal_id = NEW.proposal_id ORDER BY seq DESC LIMIT 1;
  IF last_state IN ('permitted', 'denied', 'closed') THEN
    RAISE EXCEPTION 'proposal % is final (%): no decision may follow', NEW.proposal_id, last_state;
  END IF;
  IF NEW.seq IS DISTINCT FROM coalesce(last_seq, 0) + 1 THEN
    RAISE EXCEPTION 'decision seq % of proposal % is not the next one', NEW.seq, NEW.proposal_id;
  END IF;
  -- Without an earlier decision to approve, only the gate's own `auto` permits.
  IF NEW.seq = 1 AND NEW.state = 'permitted'
      AND (NEW.verdict IS DISTINCT FROM 'auto' OR cardinality(NEW.reasons) <> 0) THEN
    RAISE EXCEPTION 'first decision of proposal % permits without auto', NEW.proposal_id;
  END IF;
  IF NEW.seq = 1 AND NEW.state = 'closed' THEN
    RAISE EXCEPTION 'first decision of proposal % cannot close it', NEW.proposal_id;
  END IF;
  IF NEW.approved_decision_id IS NOT NULL AND NEW.approved_decision_id IS DISTINCT FROM last_id THEN
    RAISE EXCEPTION 'proposal %: the approved decision is not the newest one', NEW.proposal_id;
  END IF;
  IF proposal_kind = 'message' AND NEW.route IS NOT NULL AND NEW.route <> proposal_route THEN
    RAISE EXCEPTION 'proposal %: decision route differs from the requested route', NEW.proposal_id;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER decisions_guard_insert
  BEFORE INSERT ON agent.decisions
  FOR EACH ROW EXECUTE FUNCTION agent.guard_decision_insert();
ALTER TABLE agent.decisions ENABLE ALWAYS TRIGGER decisions_guard_insert;

-- An approval permits what the parent saw: the same payout under the same policy. A reason may
-- disappear between the two decisions, never appear. AFTER, so the column checks speak first.
CREATE FUNCTION agent.guard_approval_match() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
      SELECT 1 FROM agent.decisions d
      WHERE d.decision_id = NEW.approved_decision_id AND d.proposal_id = NEW.proposal_id
        AND d.state = 'awaiting_approval'
        AND ROW(d.recipient_id, d.recipient_name, d.route, d.period, d.scope, d.policy_hash,
              d.policy_version, d.rate_paise_per_usdc)
            IS NOT DISTINCT FROM
            ROW(NEW.recipient_id, NEW.recipient_name, NEW.route, NEW.period, NEW.scope,
              NEW.policy_hash, NEW.policy_version, NEW.rate_paise_per_usdc)
        AND NEW.reasons <@ d.reasons) THEN
    RAISE EXCEPTION 'proposal %: permitted differs from the approved decision', NEW.proposal_id;
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER decisions_guard_approval
  AFTER INSERT ON agent.decisions
  FOR EACH ROW WHEN (NEW.approved_decision_id IS NOT NULL)
  EXECUTE FUNCTION agent.guard_approval_match();
ALTER TABLE agent.decisions ENABLE ALWAYS TRIGGER decisions_guard_approval;

CREATE FUNCTION agent.reject_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP;
END $$;

-- ENABLE ALWAYS keeps the guards firing under session_replication_role = replica.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['member_versions', 'policy_versions', 'proposals', 'model_attempts',
      'decisions'] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON agent.%I FOR EACH ROW EXECUTE FUNCTION agent.reject_mutation()',
      t || '_append_only', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE TRUNCATE ON agent.%I FOR EACH STATEMENT EXECUTE FUNCTION agent.reject_mutation()',
      t || '_no_truncate', t);
    EXECUTE format('ALTER TABLE agent.%I ENABLE ALWAYS TRIGGER %I', t, t || '_append_only');
    EXECUTE format('ALTER TABLE agent.%I ENABLE ALWAYS TRIGGER %I', t, t || '_no_truncate');
  END LOOP;
END $$;

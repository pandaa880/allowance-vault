-- Claims and their status history (ADR 0012, plan 04a). Append-only like the rest of the ledger:
-- a claim's current status is its latest transition row, and a claim with no rows is `requested`.
-- Rows are written only by `Ledger.applyClaimEvent`, which applies `transition()` under a per-claim
-- lock; the constraints below are the second line of defence. No personal data: opaque ids,
-- amounts and states only (OQ-17).

-- One row per claim, written once. The primary key is the second de-duplication guard after the
-- workflow id (ADR 0011): a replayed ClaimReleased cannot open the claim twice.
CREATE TABLE ledger.claims (
  claim_id          uuid NOT NULL,
  scope             text NOT NULL,
  currency          text NOT NULL,
  amount_base_units bigint NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT claims_pkey PRIMARY KEY (claim_id),
  CONSTRAINT claims_scope_ck CHECK (scope ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT claims_currency_ck CHECK (currency IN ('USDC', 'INR')),
  CONSTRAINT claims_amount_ck CHECK (amount_base_units > 0)
);

-- One row per status change. `seq` counts from 1 per claim; the primary key makes a second writer
-- that read the same latest row fail instead of forking the history.
CREATE TABLE ledger.claim_transitions (
  claim_id         uuid NOT NULL,
  seq              integer NOT NULL,
  from_state       text NOT NULL,
  event            text NOT NULL,
  to_state         text NOT NULL,
  receipt_verified boolean,
  failure_reason   text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT claim_transitions_pkey PRIMARY KEY (claim_id, seq),
  CONSTRAINT claim_transitions_claim_fk FOREIGN KEY (claim_id) REFERENCES ledger.claims (claim_id),
  CONSTRAINT claim_transitions_seq_ck CHECK (seq >= 1),
  CONSTRAINT claim_transitions_from_state_ck CHECK (from_state IN
    ('requested', 'reserved', 'payout_unknown', 'paid', 'settled', 'failed')),
  CONSTRAINT claim_transitions_to_state_ck CHECK (to_state IN
    ('requested', 'reserved', 'payout_unknown', 'paid', 'settled', 'failed')),
  CONSTRAINT claim_transitions_event_ck CHECK (event IN
    ('reserved', 'reserve_refused', 'submit_unknown', 'partner_paid', 'partner_failed', 'reconciled')),
  CONSTRAINT claim_transitions_failure_reason_ck CHECK (failure_reason IN
    ('reserve_refused', 'partner_failed')),
  -- `paid` carries the receipt flag and `failed` its reason; no other state carries either.
  CONSTRAINT claim_transitions_detail_ck CHECK (
    (to_state = 'paid') = (receipt_verified IS NOT NULL)
    AND (to_state = 'failed') = (failure_reason IS NOT NULL)),
  -- A failure is named after the event that caused it. The full transition table stays in
  -- `transition()`: the only writer is applyClaimEvent, and the table is append-only.
  CONSTRAINT claim_transitions_failure_event_ck CHECK (
    to_state <> 'failed' OR failure_reason = event)
);

-- Postings that belong to a claim are summed per claim to guard L1 (a claim's money leaves
-- `reserved` at most once), so look them up by claim.
CREATE INDEX transactions_claim_idx ON ledger.transactions (claim_id) WHERE claim_id IS NOT NULL;

-- Same append-only guards as 0001 (ledger.reject_mutation), firing even in replica mode.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['claims', 'claim_transitions'] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON ledger.%I FOR EACH ROW EXECUTE FUNCTION ledger.reject_mutation()',
      t || '_append_only', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE TRUNCATE ON ledger.%I FOR EACH STATEMENT EXECUTE FUNCTION ledger.reject_mutation()',
      t || '_no_truncate', t);
    EXECUTE format('ALTER TABLE ledger.%I ENABLE ALWAYS TRIGGER %I', t, t || '_append_only');
    EXECUTE format('ALTER TABLE ledger.%I ENABLE ALWAYS TRIGGER %I', t, t || '_no_truncate');
  END LOOP;
END $$;

-- FX terms and quotes per claim (ADR 0014, spec 05e-1): the policy snapshot the claim runs under,
-- every rate the family confirmed (the latest is the band anchor) and every quote bound to it.
-- Append-only like the rest of the ledger. Rates are paise per 1 USDC; times are unix
-- milliseconds, so a replayed value compares exactly. No personal data: opaque ids and numbers.
-- The bigint durations and times are read back as JavaScript numbers, so they are capped at
-- 9007199254740991 (2^53 - 1); rates and amounts are read as BigInt and need no such cap.
--
-- Two rules are not constraints here: a rate is re-confirmed only while the claim is `fx_hold`,
-- and a quote is bound only while it is `reserved` or `payout_unknown`. The status is the latest
-- `claim_transitions` row, so a CHECK cannot read it, and a trigger could not see a concurrent,
-- uncommitted transition without taking the claim lock. The only writer is the ledger's use case,
-- which checks the status under the same per-claim lock as `applyClaimEvent`.

-- Written once per claim.
CREATE TABLE ledger.claim_fx_terms (
  claim_id       uuid NOT NULL,
  policy_id      text NOT NULL,
  policy_version integer NOT NULL,
  band_bps       integer NOT NULL,
  hold_ttl_ms    bigint NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT claim_fx_terms_pkey PRIMARY KEY (claim_id),
  CONSTRAINT claim_fx_terms_claim_fk FOREIGN KEY (claim_id) REFERENCES ledger.claims (claim_id),
  CONSTRAINT claim_fx_terms_policy_id_ck CHECK (policy_id ~ '^[A-Za-z0-9._:-]{1,64}$'),
  CONSTRAINT claim_fx_terms_policy_version_ck CHECK (policy_version > 0),
  CONSTRAINT claim_fx_terms_band_ck CHECK (band_bps BETWEEN 0 AND 10000),
  CONSTRAINT claim_fx_terms_hold_ttl_ck CHECK (hold_ttl_ms BETWEEN 1 AND 9007199254740991)
);

-- `seq` 1 is the rate recorded with the terms; each re-confirm adds the next one under the
-- caller's idempotency key, so a redelivered signal cannot add a second rate.
CREATE TABLE ledger.claim_confirmed_rates (
  claim_id            uuid NOT NULL,
  seq                 integer NOT NULL,
  rate_paise_per_usdc bigint NOT NULL,
  idempotency_key     text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT claim_confirmed_rates_pkey PRIMARY KEY (claim_id, seq),
  CONSTRAINT claim_confirmed_rates_claim_key_uq UNIQUE (claim_id, idempotency_key),
  CONSTRAINT claim_confirmed_rates_terms_fk FOREIGN KEY (claim_id)
    REFERENCES ledger.claim_fx_terms (claim_id),
  CONSTRAINT claim_confirmed_rates_seq_ck CHECK (seq >= 1),
  CONSTRAINT claim_confirmed_rates_rate_ck CHECK (rate_paise_per_usdc > 0),
  CONSTRAINT claim_confirmed_rates_key_first_ck CHECK ((seq = 1) = (idempotency_key IS NULL)),
  CONSTRAINT claim_confirmed_rates_key_ck CHECK (octet_length(idempotency_key) BETWEEN 1 AND 200)
);

-- A quote id belongs to one claim for good. `bind_seq` only orders the reads.
CREATE TABLE ledger.claim_quotes (
  quote_id            text NOT NULL,
  claim_id            uuid NOT NULL,
  bind_seq            bigint GENERATED ALWAYS AS IDENTITY,
  rate_paise_per_usdc bigint NOT NULL,
  target_paise        bigint NOT NULL,
  quote_created_at_ms bigint NOT NULL,
  quote_expires_at_ms bigint NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT claim_quotes_pkey PRIMARY KEY (quote_id),
  CONSTRAINT claim_quotes_terms_fk FOREIGN KEY (claim_id)
    REFERENCES ledger.claim_fx_terms (claim_id),
  CONSTRAINT claim_quotes_quote_id_ck CHECK (quote_id ~ '^[A-Za-z0-9._:-]{1,255}$'),
  CONSTRAINT claim_quotes_rate_ck CHECK (rate_paise_per_usdc > 0),
  CONSTRAINT claim_quotes_target_ck CHECK (target_paise > 0),
  CONSTRAINT claim_quotes_created_ck CHECK
    (quote_created_at_ms BETWEEN 1 AND 9007199254740991),
  CONSTRAINT claim_quotes_expiry_ck CHECK
    (quote_expires_at_ms > quote_created_at_ms AND quote_expires_at_ms <= 9007199254740991)
);
CREATE INDEX claim_quotes_claim_idx ON ledger.claim_quotes (claim_id, bind_seq);

-- Same append-only guards as the earlier migrations, firing even in replica mode.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['claim_fx_terms', 'claim_confirmed_rates', 'claim_quotes'] LOOP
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

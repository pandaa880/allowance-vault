-- What the reader has seen on chain (ADR 0018, part A). Public data only.
--
-- A u64 does not fit bigint, so a slot is numeric(20, 0). Amounts are not columns: they are in
-- `data`, the bytes the chain holds, and as decimal strings in `payload`, so nothing is rounded.

CREATE SCHEMA chain;

-- One row: the cluster this database was filled from.
CREATE TABLE chain.cluster (
  singleton    boolean NOT NULL DEFAULT true,
  genesis_hash text NOT NULL,
  CONSTRAINT cluster_pkey PRIMARY KEY (singleton),
  CONSTRAINT cluster_singleton_ck CHECK (singleton),
  CONSTRAINT cluster_hash_ck CHECK (genesis_hash ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$')
);

CREATE TABLE chain.allowances (
  address          text NOT NULL,
  cursor_signature text,
  cursor_slot      numeric(20, 0),
  trusted          boolean NOT NULL DEFAULT false,
  CONSTRAINT allowances_pkey PRIMARY KEY (address),
  CONSTRAINT allowances_address_ck CHECK (address ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  CONSTRAINT allowances_cursor_ck CHECK ((cursor_signature IS NULL) = (cursor_slot IS NULL)),
  CONSTRAINT allowances_cursor_signature_ck
    CHECK (cursor_signature ~ '^[1-9A-HJ-NP-Za-km-z]{64,88}$'),
  CONSTRAINT allowances_cursor_slot_ck
    CHECK (cursor_slot BETWEEN 0 AND 18446744073709551615)
);

CREATE TABLE chain.events (
  signature   text NOT NULL,
  outer_index integer NOT NULL,
  inner_index integer NOT NULL,
  allowance   text NOT NULL,
  slot        numeric(20, 0) NOT NULL,
  name        text NOT NULL,
  data        bytea NOT NULL,
  payload     jsonb NOT NULL,
  position    bigint GENERATED ALWAYS AS IDENTITY,
  CONSTRAINT events_pkey PRIMARY KEY (signature, outer_index, inner_index),
  CONSTRAINT events_allowance_fk FOREIGN KEY (allowance) REFERENCES chain.allowances (address),
  CONSTRAINT events_signature_ck CHECK (signature ~ '^[1-9A-HJ-NP-Za-km-z]{64,88}$'),
  CONSTRAINT events_index_ck CHECK (outer_index >= 0 AND inner_index >= 0),
  CONSTRAINT events_slot_ck CHECK (slot BETWEEN 0 AND 18446744073709551615),
  CONSTRAINT events_name_ck CHECK (name IN (
    'AllowanceCreated',
    'ChangeCancelled',
    'ClaimApproved',
    'ClaimCancelled',
    'ClaimClosed',
    'ClaimExpired',
    'ClaimRefunded',
    'ClaimRejected',
    'ClaimReleased',
    'ClaimRequested',
    'Funded',
    'GuardianApplied',
    'GuardianLeft',
    'GuardianQueued',
    'GuardianResigning',
    'LimitsApplied',
    'LimitsQueued',
    'PayoutConfirmed',
    'PayoutFailed',
    'RentWithdrawn',
    'ResignationCancelled',
    'RouteAdded',
    'RouteApplied',
    'RouteDisabled',
    'RouteQueued',
    'RulesTightened',
    'TighteningUndone',
    'WithdrawalWalletApplied',
    'WithdrawalWalletQueued',
    'Withdrawn'
  ))
);
CREATE INDEX events_allowance_idx ON chain.events (allowance, slot, position);
CREATE INDEX events_slot_idx ON chain.events (slot, position);

CREATE FUNCTION chain.reject_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP;
END $$;

-- A cursor moved back or cleared would not lose events, but would say less was read than was.
CREATE FUNCTION chain.keep_cursor() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.cursor_slot IS NOT NULL
     AND (NEW.cursor_slot IS NULL OR NEW.cursor_slot < OLD.cursor_slot) THEN
    RAISE EXCEPTION 'the cursor of % may not go back', OLD.address;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER allowances_keep_cursor
  BEFORE UPDATE ON chain.allowances
  FOR EACH ROW EXECUTE FUNCTION chain.keep_cursor();

CREATE TRIGGER events_append_only
  BEFORE UPDATE OR DELETE ON chain.events
  FOR EACH ROW EXECUTE FUNCTION chain.reject_mutation();
CREATE TRIGGER events_no_truncate
  BEFORE TRUNCATE ON chain.events
  FOR EACH STATEMENT EXECUTE FUNCTION chain.reject_mutation();
CREATE TRIGGER cluster_append_only
  BEFORE UPDATE OR DELETE ON chain.cluster
  FOR EACH ROW EXECUTE FUNCTION chain.reject_mutation();
CREATE TRIGGER cluster_no_truncate
  BEFORE TRUNCATE ON chain.cluster
  FOR EACH STATEMENT EXECUTE FUNCTION chain.reject_mutation();

ALTER TABLE chain.allowances ENABLE ALWAYS TRIGGER allowances_keep_cursor;
ALTER TABLE chain.events ENABLE ALWAYS TRIGGER events_append_only;
ALTER TABLE chain.events ENABLE ALWAYS TRIGGER events_no_truncate;
ALTER TABLE chain.cluster ENABLE ALWAYS TRIGGER cluster_append_only;
ALTER TABLE chain.cluster ENABLE ALWAYS TRIGGER cluster_no_truncate;

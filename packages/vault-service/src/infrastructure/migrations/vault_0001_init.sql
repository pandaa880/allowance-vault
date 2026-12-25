-- What the family told us about a claim before it was on chain (ADR 0018). `details` and `salt`
-- are personal data: they go to the partner in the pay call and nowhere else. A u64 does not fit
-- bigint, but a confirmed rate is at most the ledger's bigint.

CREATE SCHEMA vault;

-- Keyed by the biller hash too: another request may take the same claim number.
CREATE TABLE vault.claim_details (
  claim_address  text NOT NULL,
  biller_hash    bytea NOT NULL,
  details        text NOT NULL,
  salt           bytea NOT NULL,
  confirmed_rate bigint NOT NULL,
  CONSTRAINT claim_details_pkey PRIMARY KEY (claim_address, biller_hash),
  CONSTRAINT claim_details_address_ck CHECK (claim_address ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  CONSTRAINT claim_details_hash_ck CHECK (octet_length(biller_hash) = 32),
  CONSTRAINT claim_details_salt_ck CHECK (octet_length(salt) = 32),
  CONSTRAINT claim_details_details_ck CHECK (char_length(details) BETWEEN 1 AND 512),
  CONSTRAINT claim_details_rate_ck CHECK (confirmed_rate > 0)
);

-- A stored row never changes: a confirmed rate cannot be moved. Deleting is left possible, for
-- the removal of payee details that is still to be built.
CREATE FUNCTION vault.reject_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION '% rows never change: % is not allowed', TG_TABLE_NAME, TG_OP;
END $$;

CREATE TRIGGER claim_details_no_update
  BEFORE UPDATE ON vault.claim_details
  FOR EACH ROW EXECUTE FUNCTION vault.reject_update();
ALTER TABLE vault.claim_details ENABLE ALWAYS TRIGGER claim_details_no_update;

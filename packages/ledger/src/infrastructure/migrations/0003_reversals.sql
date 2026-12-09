-- Reversals (ADR 0014, spec 05b): a partner can send a payout back. Adds the `restored` account
-- kind (credit-normal: money handed back into a period's cap), two claim states (`fx_hold`,
-- `reversed`), their events and failure reasons, and a table that records a return that arrives
-- after the claim already `settled` (the claim stays settled; the return is linked to its refund
-- transaction). Append-only like the rest of the ledger; the application's `transition()` remains
-- the only writer of claim history.

-- `restored` joins the account kinds: it is credit-normal, so a credit raises the scope's `unused`.
ALTER TABLE ledger.accounts DROP CONSTRAINT accounts_kind_ck;
ALTER TABLE ledger.accounts ADD CONSTRAINT accounts_kind_ck CHECK (kind IN
  ('source', 'authorized', 'reserved', 'released', 'refunded', 'fx_adjustment', 'restored'));

-- `refunded` only ever goes up (ADR 0012 addendum 2026-12-09): a credit would lower the cumulative
-- refund figure and erase the audit trail, so the database refuses it whatever the caller does.
-- Scopes cannot contain "/", so the suffix match names exactly the `refunded` accounts.
-- `restored <= refunded` per scope is a cross-row sum, so it cannot be a CHECK; the ledger enforces
-- it under the scope lock (`OverRestored`), as it does for `OverCommitted`.
ALTER TABLE ledger.journal_entries ADD CONSTRAINT journal_entries_refunded_debit_only_ck
  CHECK (NOT (direction = 'credit' AND account_id LIKE '%/refunded'));
-- `fx_adjustment` likewise only grows: `unused` subtracts it, so a credit would manufacture cap.
ALTER TABLE ledger.journal_entries ADD CONSTRAINT journal_entries_fx_adjustment_debit_only_ck
  CHECK (NOT (direction = 'credit' AND account_id LIKE '%/fx_adjustment'));

-- The claim state machine gains `fx_hold` (an FX quote is on hold) and `reversed` (a partner sent
-- the payout back), their events, and the two failure reasons that end an FX hold.
ALTER TABLE ledger.claim_transitions DROP CONSTRAINT claim_transitions_from_state_ck;
ALTER TABLE ledger.claim_transitions ADD CONSTRAINT claim_transitions_from_state_ck CHECK (from_state IN
  ('requested', 'reserved', 'fx_hold', 'payout_unknown', 'paid', 'settled', 'failed', 'reversed'));

ALTER TABLE ledger.claim_transitions DROP CONSTRAINT claim_transitions_to_state_ck;
ALTER TABLE ledger.claim_transitions ADD CONSTRAINT claim_transitions_to_state_ck CHECK (to_state IN
  ('requested', 'reserved', 'fx_hold', 'payout_unknown', 'paid', 'settled', 'failed', 'reversed'));

ALTER TABLE ledger.claim_transitions DROP CONSTRAINT claim_transitions_event_ck;
ALTER TABLE ledger.claim_transitions ADD CONSTRAINT claim_transitions_event_ck CHECK (event IN
  ('reserved', 'reserve_refused', 'submit_unknown', 'partner_paid', 'partner_failed', 'reconciled',
   'fx_hold', 'reconfirmed', 'fx_declined', 'fx_hold_expired', 'partner_reversed'));

ALTER TABLE ledger.claim_transitions DROP CONSTRAINT claim_transitions_failure_reason_ck;
ALTER TABLE ledger.claim_transitions ADD CONSTRAINT claim_transitions_failure_reason_ck CHECK (failure_reason IN
  ('reserve_refused', 'partner_failed', 'fx_declined', 'fx_hold_expired'));

-- One row per partner payout that came back after the claim already `settled`. The primary key
-- doubles as the idempotency guard: a second call with the same (claim, payout) replays instead of
-- recording the return twice. `reason` values are tied to `ADJUSTMENT_REASONS` by a test.
CREATE TABLE ledger.post_settlement_adjustments (
  claim_id          uuid NOT NULL,
  partner_payout_id text NOT NULL,
  reason            text NOT NULL,
  refund_txn_id     uuid NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT post_settlement_adjustments_pkey PRIMARY KEY (claim_id, partner_payout_id),
  CONSTRAINT post_settlement_adjustments_claim_fk FOREIGN KEY (claim_id) REFERENCES ledger.claims (claim_id),
  CONSTRAINT post_settlement_adjustments_refund_fk FOREIGN KEY (refund_txn_id) REFERENCES ledger.transactions (id),
  -- One refund backs at most one adjustment record.
  CONSTRAINT post_settlement_adjustments_refund_uq UNIQUE (refund_txn_id),
  CONSTRAINT post_settlement_adjustments_partner_payout_ck CHECK
    (partner_payout_id ~ '^[A-Za-z0-9._:-]{1,100}$'),
  CONSTRAINT post_settlement_adjustments_reason_ck CHECK
    (reason IN ('bank_return', 'partner_recall', 'other'))
);

-- Same append-only guards as 0001 and 0002 (ledger.reject_mutation), firing even in replica mode.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['post_settlement_adjustments'] LOOP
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

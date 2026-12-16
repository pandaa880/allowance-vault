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
-- The kind is the text after the only "/" (scopes cannot contain one), compared exactly with
-- split_part, so no LIKE wildcard (`_`) can match another kind.
-- `restored <= refunded` per scope is a cross-row sum, so it cannot be a CHECK; the ledger enforces
-- it under the scope lock (`OverRestored`), as it does for `OverCommitted`.
ALTER TABLE ledger.journal_entries ADD CONSTRAINT journal_entries_refunded_debit_only_ck
  CHECK (NOT (direction = 'credit' AND split_part(account_id, '/', 2) = 'refunded'));
-- `fx_adjustment` likewise only grows: `unused` subtracts it, so a credit would manufacture cap.
ALTER TABLE ledger.journal_entries ADD CONSTRAINT journal_entries_fx_adjustment_debit_only_ck
  CHECK (NOT (direction = 'credit' AND split_part(account_id, '/', 2) = 'fx_adjustment'));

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

-- "A claim is `reversed` only together with its refund" is enforced in the application, not here:
-- `applyClaimEvent` refuses `partner_reversed`, and `reverseClaim` writes the transition, the refund
-- and the restore in one transaction. A database rule would need a deferred trigger that joins
-- `claim_transitions` to the claim's journal entries at commit; the only writer of both tables is
-- that one use case, so the trigger would add cost without closing a path the app leaves open.

-- One row per partner payout that came back after the claim already `settled`. The primary key
-- doubles as the idempotency guard: a second call with the same (claim, payout) replays instead of
-- recording the return twice. `reason` values are tied to `ADJUSTMENT_REASONS` by a test.
-- Target for the composite foreign key below (id alone is already unique, so this adds no rule).
ALTER TABLE ledger.transactions ADD CONSTRAINT transactions_id_claim_kind_uq UNIQUE (id, claim_id, kind);

CREATE TABLE ledger.post_settlement_adjustments (
  id                uuid NOT NULL,
  claim_id          uuid NOT NULL,
  partner_payout_id text NOT NULL,
  reason            text NOT NULL,
  refund_txn_id     uuid NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  -- Own id, so later adjustments without a partner payout (manual, ADR 0012) and an approval
  -- record pointing at one fit without reshaping the table.
  CONSTRAINT post_settlement_adjustments_pkey PRIMARY KEY (id),
  -- One record per returned partner payout of a claim: the replay rule, kept in the database.
  CONSTRAINT post_settlement_adjustments_claim_payout_uq UNIQUE (claim_id, partner_payout_id),
  CONSTRAINT post_settlement_adjustments_claim_fk FOREIGN KEY (claim_id) REFERENCES ledger.claims (claim_id),
  -- The refund must be a `refund` transaction of this same claim, not any transaction id.
  refund_kind       text NOT NULL DEFAULT 'refund',
  CONSTRAINT post_settlement_adjustments_refund_kind_ck CHECK (refund_kind = 'refund'),
  CONSTRAINT post_settlement_adjustments_refund_fk FOREIGN KEY (refund_txn_id, claim_id, refund_kind)
    REFERENCES ledger.transactions (id, claim_id, kind),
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

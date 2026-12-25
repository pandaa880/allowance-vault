-- A claim that ended on chain with nothing captured gets its own failure reason (ADR 0019, point 8),
-- instead of `partner_failed` or `fx_hold_expired`. Rows already written keep their reason.

ALTER TABLE ledger.claim_transitions DROP CONSTRAINT claim_transitions_event_ck;
ALTER TABLE ledger.claim_transitions ADD CONSTRAINT claim_transitions_event_ck CHECK (event IN
  ('reserved', 'reserve_refused', 'submit_unknown', 'partner_paid', 'partner_failed', 'reconciled',
   'fx_hold', 'reconfirmed', 'fx_declined', 'fx_hold_expired', 'partner_reversed',
   'ended_on_chain'));

ALTER TABLE ledger.claim_transitions DROP CONSTRAINT claim_transitions_failure_reason_ck;
ALTER TABLE ledger.claim_transitions ADD CONSTRAINT claim_transitions_failure_reason_ck CHECK (failure_reason IN
  ('reserve_refused', 'partner_failed', 'fx_declined', 'fx_hold_expired', 'ended_on_chain'));

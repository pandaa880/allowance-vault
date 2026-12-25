-- The payout service looks a claim up by its address, which every claim event carries.
CREATE INDEX events_claim_idx ON chain.events ((payload ->> 'claim'), slot, position);

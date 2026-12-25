-- How fresh the reader's picture of an allowance is. Both times are the database's clock.

-- When a sweep last found the events and the accounts to agree. Distrust does not clear it.
ALTER TABLE chain.allowances ADD COLUMN matched_at timestamptz;

-- Counts for an allowance that never matched. For one tracked before this, it is the migration.
ALTER TABLE chain.allowances ADD COLUMN tracked_at timestamptz NOT NULL DEFAULT now();

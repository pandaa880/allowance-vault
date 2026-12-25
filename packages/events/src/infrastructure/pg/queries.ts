// Every statement the reader runs.

/** Ages are taken here, from the clock that wrote the times. */
const ALLOWANCE = `SELECT address, cursor_signature, cursor_slot, trusted,
    floor(extract(epoch FROM matched_at) * 1000)::float8 AS matched_at_ms,
    floor(extract(epoch FROM statement_timestamp() - matched_at) * 1000)::float8 AS age_ms,
    floor(extract(epoch FROM statement_timestamp() - tracked_at) * 1000)::float8 AS tracked_age_ms
  FROM chain.allowances`;

export const chainQueries = {
  begin: 'BEGIN',
  commit: 'COMMIT',
  rollback: 'ROLLBACK',
  /** $1 namespace, $2 allowance. Two-int form, apart from the ledger's single-bigint locks. */
  tryLock: 'SELECT pg_try_advisory_lock($1::int, hashtext($2)) AS done',
  unlock: 'SELECT pg_advisory_unlock($1::int, hashtext($2)) AS done',
  selectCluster: 'SELECT genesis_hash FROM chain.cluster',
  /** $1 genesis hash. */
  insertCluster: 'INSERT INTO chain.cluster (genesis_hash) VALUES ($1) ON CONFLICT DO NOTHING',
  /** $1 address. */
  insertAllowance: 'INSERT INTO chain.allowances (address) VALUES ($1) ON CONFLICT DO NOTHING',
  selectAllowances: `${ALLOWANCE} ORDER BY address`,
  /** $1 address. */
  selectAllowance: `${ALLOWANCE} WHERE address = $1`,
  /** $1 allowance. */
  selectEvents: `SELECT signature, outer_index, inner_index, allowance, slot, name, data
    FROM chain.events WHERE allowance = $1 ORDER BY slot, position`,
  /** $1 claim address. */
  selectClaimEvents: `SELECT signature, outer_index, inner_index, allowance, slot, name, data
    FROM chain.events WHERE payload ->> 'claim' = $1 ORDER BY slot, position`,
  /** $1 signature, $2 outer index, $3 inner index. */
  selectEvent: `SELECT signature, outer_index, inner_index, allowance, slot, name, data
    FROM chain.events WHERE signature = $1 AND outer_index = $2 AND inner_index = $3`,
  /** $1 to $8 in column order. Returns no row when the key is taken. */
  insertEvent: `INSERT INTO chain.events
      (signature, outer_index, inner_index, allowance, slot, name, data, payload)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    ON CONFLICT ON CONSTRAINT events_pkey DO NOTHING
    RETURNING signature`,
  /** $1 allowance, $2 signature, $3 slot. */
  advanceCursor: `UPDATE chain.allowances SET cursor_signature = $2, cursor_slot = $3
    WHERE address = $1 AND (cursor_slot IS NULL OR cursor_slot <= $3)`,
  /** $1 allowance, $2 trusted. */
  setTrusted: `UPDATE chain.allowances SET trusted = $2,
      matched_at = CASE WHEN $2 THEN clock_timestamp() ELSE matched_at END
    WHERE address = $1`,
  oldestEvent: 'SELECT signature, slot FROM chain.events ORDER BY slot, position LIMIT 1',
} as const;

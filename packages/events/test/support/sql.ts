// Test-only SQL: throwaway databases, inspection, and attacks on the schema.
export const testQueries = {
  createDatabase: (name: string) => `CREATE DATABASE ${name}`,
  dropDatabase: (name: string) => `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`,
  disableAppendOnly: 'ALTER TABLE chain.events DISABLE TRIGGER events_append_only',
  enableAppendOnly: 'ALTER TABLE chain.events ENABLE ALWAYS TRIGGER events_append_only',
  deleteByName: 'DELETE FROM chain.events WHERE allowance = $1 AND name = $2',
  signaturesByName: 'SELECT signature FROM chain.events WHERE allowance = $1 AND name = $2',
  updateEvent: "UPDATE chain.events SET name = 'Funded'",
  deleteEvent: 'DELETE FROM chain.events',
  truncateEvents: 'TRUNCATE chain.events',
  updateCluster: 'UPDATE chain.cluster SET genesis_hash = genesis_hash',
  /** $1 address, $2 seconds: as if tracked, and last matched, that much longer ago. */
  makeOlder: `UPDATE chain.allowances SET tracked_at = tracked_at - make_interval(secs => $2),
    matched_at = matched_at - make_interval(secs => $2) WHERE address = $1`,
  moveCursorBack: 'UPDATE chain.allowances SET cursor_slot = cursor_slot - 1 WHERE address = $1',
  clearCursor:
    'UPDATE chain.allowances SET cursor_signature = NULL, cursor_slot = NULL WHERE address = $1',
  nameCheck: `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
    WHERE conname = 'events_name_ck'`,
  payloadByName: 'SELECT payload, slot FROM chain.events WHERE allowance = $1 AND name = $2',
} as const;

// Every statement the service runs.
export const vaultQueries = {
  /** $1 claim address, $2 biller hash, $3 details, $4 salt, $5 rate. No row when the key is taken. */
  insertDetails: `INSERT INTO vault.claim_details
      (claim_address, biller_hash, details, salt, confirmed_rate)
    VALUES ($1, $2, $3, $4, $5::bigint)
    ON CONFLICT ON CONSTRAINT claim_details_pkey DO NOTHING
    RETURNING claim_address`,
  /** $1 claim address, $2 biller hash. */
  selectDetails: `SELECT details, salt, confirmed_rate::text AS confirmed_rate
    FROM vault.claim_details WHERE claim_address = $1 AND biller_hash = $2`,
} as const;

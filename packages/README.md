# packages

Created slice by slice (v2+ plan §3). Slice 1 packages are built and released in `v0.1.0`: `ledger`, `mock-partner`, `payout-workflow`, `events`.

| Package            | Slice | What                                                                                                                                                                                                                                                   |
| ------------------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ledger/`          | 1     | Postgres double-entry ledger: schema, migrations, idempotency-key table, posting functions. Integer base units (USDC 6 dp, INR paise).                                                                                                                 |
| `payout-workflow/` | 1     | Temporal (TypeScript) `PayoutWorkflow(claimId)`: reserve, pay the partner with a stable idempotency key, poll until it answers (webhooks: slice 2), settle or release.                                                                                 |
| `mock-partner/`    | 1     | Mock licensed partner with HMAC-signed webhooks. Behaves as a well-behaved partner (ADR 0011 addendum); faults: debit then time out (slice 1); duplicate, out-of-order and badly signed webhooks, reversal (slice 2); FX quotes with expiry (slice 2). |
| `events/`          | 1 → 3 | `ClaimReleased` event source: a fake source in slice 1, replaced by the finalized-event indexer in slice 3.                                                                                                                                            |
| `client/`          | 3     | Codama-generated `@solana/kit` client for `allowance_vault`, generated from the IDL and committed.                                                                                                                                                     |
| `ui/`              | 4     | Shared React components (amounts in base units, money formatting, light/dark tokens), if the app needs them.                                                                                                                                           |

# Architecture decision records

One file per decision: `NNNN-short-title.md`, copied from [0000-template.md](0000-template.md).
Write it when you decide, not after. Superseded ADRs stay, marked "Superseded by NNNN".

| ADR                                                   | Title                                                                                                 | Status             | Date       |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------ | ---------- |
| [0001](0001-market-neutral-program-payout-adapter.md) | Market-neutral program, payout adapter per market (India first)                                       | accepted, see 0016 | 2026-11-11 |
| [0002](0002-where-funds-sit.md)                       | Where funds sit (D1)                                                                                  | accepted, see 0016 | 2026-11-11 |
| [0003](0003-categories-as-payee-routes.md)            | Categories are payee routes, not merchant codes (D2)                                                  | accepted, see 0016 | 2026-11-11 |
| [0004](0004-guardian.md)                              | Guardian co-sign, binding and limits (D3)                                                             | accepted, see 0016 | 2026-11-11 |
| [0005](0005-periods.md)                               | Periods: fixed 30-day index from a UTC anchor (D4)                                                    | accepted, see 0016 | 2026-11-11 |
| [0006](0006-claim-lifecycle.md)                       | Claim lifecycle and one spender role (D5)                                                             | accepted, see 0016 | 2026-11-11 |
| [0007](0007-rule-changes.md)                          | Rule changes: versioned, queued, timelocked (D6)                                                      | accepted, see 0016 | 2026-11-11 |
| [0008](0008-exits-withdrawal-pause.md)                | Exit paths: withdrawal account, pause, upgrade authority                                              | accepted, see 0016 | 2026-11-11 |
| [0009](0009-fees-and-rent.md)                         | Who pays fees and rent                                                                                | accepted, see 0016 | 2026-11-11 |
| [0010](0010-payout-receipts.md)                       | Payout receipts and partner attestation                                                               | accepted, see 0016 | 2026-11-11 |
| [0011](0011-off-chain-payout-architecture.md)         | Off-chain payout architecture (Temporal workflow, mock partner, idempotency keys)                     | accepted           | 2026-11-24 |
| [0012](0012-ledger-model.md)                          | Ledger model (double-entry, append-only, idempotency table, base units)                               | accepted           | 2026-11-24 |
| [0013](0013-node-runtime-and-dependency-versions.md)  | Node runtime (24 now, 26 later) and exact dependency versions                                         | accepted           | 2026-11-26 |
| [0014](0014-fx-quote-policy.md)                       | FX quote policy (re-quote on expiry, one-sided 1 % consent band, hold TTL, partner honours the quote) | accepted           | 2026-12-09 |
| [0015](0015-agent-proposals-and-policy-gate.md)       | Agent proposals: the model proposes, a policy gate decides                                            | proposed           | 2026-12-23 |
| [0016](0016-on-chain-vault-and-claims.md)             | The on-chain program: vault, claims and how a payout is captured                                      | accepted           | 2026-12-25 |
| [0017](0017-transaction-landing.md)                   | Transaction landing: record first, resend the same bytes, prove expiry                                | accepted           | 2026-12-25 |
| [0018](0018-chain-events-and-payout-start.md)         | Reading the chain with a gap check, and starting payouts from finalized approvals                     | accepted           | 2026-12-25 |
| [0019](0019-three-way-reconciliation.md)              | Comparing the chain, the ledger and the partner                                                       | accepted           | 2026-12-25 |
| [0020](0020-app-and-hosted-demo.md)                   | The app and the hosted demo: keys, sponsor, what the screens may say                                  | accepted           | 2026-12-26 |
| [0021](0021-app-structure-and-ui-state.md)            | How the app is built: layers, state machines, styles                                                  | accepted           | 2026-12-26 |
| [0022](0022-database-roles-and-rules.md)              | Database logins and rules the database enforces                                                       | accepted           | 2026-12-27 |

Slice 2 also adds an addendum to 0012 (reversals and the restore entry, 2026-12-09). ADR 0017 covers transaction
landing and the durable-nonce stance (slice 3). v2+ notes (2026-11-20) are appended as "Update" sections to
0002, 0003, 0006, 0009 and 0010. ADR 0016 accepts 0001 to 0010 and lists what it changes.

# 0019 — Comparing the chain, the ledger and the partner

- **Status:** accepted
- **Date:** 2026-12-25

## Problem

Slice 2 compares the ledger with the partner's statement (ADR 0012). Since slice 3 the USDC leaves a vault on chain, so a third record exists, and it is the only one we cannot get wrong. Requirement FR-27 and invariant L6 ask that all three agree, or that a report names the difference.

## Decision

1. **The chain side is our stored events, not new RPC calls.** The sweep already proves them against the accounts (ADR 0018). A report uses an allowance only if its last match is later than the end of the report's window. Otherwise the report says `chain_behind` for it and is not clean.
2. **The window decides what must agree.** Whatever happened on chain before the end of the window must show in the ledger and at the partner. The window ends some minutes before now, and the ledger and the statement are read before the chain.
3. **All claims of tracked allowances are compared, not only those in the window.** An old difference is reported until it is resolved.
4. **One key.** A statement line that names a claim by its address is matched under the ledger's id for that address.
5. **What is reported,** for claims on our partner's routes:

| Finding                    | Meaning                                                                            |
| -------------------------- | ---------------------------------------------------------------------------------- |
| `chain_behind`             | The stored events are not proven up to the end of the window                       |
| `released_not_booked`      | The USDC left the vault, and the ledger shows neither a payout nor its return      |
| `booked_not_released`      | The ledger shows a payout, and the USDC never left the vault                       |
| `captured_not_at_partner`  | The partner took the USDC and has no payout for the claim                          |
| `confirmed_not_at_partner` | The partner confirmed on chain a payout that its statement does not have           |
| `chain_amount_mismatch`    | The amounts differ                                                                 |
| `refund_not_booked`        | The USDC came back, and the ledger still counts it as spent or set aside           |
| `refund_not_on_chain`      | The ledger booked a return, and the USDC did not come back                         |
| `reserve_after_ending`     | The claim ended with nothing taken, and the ledger still holds its reserve         |
| `payout_failed_on_chain`   | The partner declared the payout failed on chain, and it shows as paid elsewhere    |

6. **The report still moves no money.** It settles a claim only when all three agree, and starts a reversal only with the claim's address, so that the reversal waits for the refund on chain. Every finding above is for a person, with one exception: `refund_not_booked` beside a reversal line of the same payout. The partner's statement and the chain then tell the same story, a lost webhook, and the reversal is started.
7. **Wallet-route claims are not booked in the ledger.** Their whole life is one program instruction: there is no partner, no INR and nothing to wait for, so a booking would only copy the event. The sweep proves them. The report counts them. The ledger's cap is therefore looser than the chain's for an allowance that uses both routes; the chain's is the one that binds.
8. **"Ended on chain" gets its own failure reason** in the ledger, instead of `partner_failed` or `fx_hold_expired`.

## Consequences

- A clean report means: every USDC that left a vault for our partner is a payout that the partner lists and the ledger holds, or came back.
- When a case is unclear it is reported. A claim whose route is not among the events counts as ours, and a ledger claim that the chain does not show is `booked_not_released` also while it only holds a reserve.
- A match just after the window's end can miss its last seconds, since finalized data lags. The next run finds what was missed, because all claims are compared.
- A mock partner that restarts forgets its payouts, and every earlier claim is then reported.
- One node's lies pass through to the report, as in ADR 0017.
- Comparing all claims grows with history. That is fine for thousands; later it needs a cut-off for claims that all three closed.

## Rejected

- **Reading accounts live for the report.** They are closed after a claim ends, and it would be a second reader with its own mistakes.
- **Repairing differences automatically.** A difference means that an assumption is wrong. Acting on it could turn one error into two.

# 05 — Invariants

> Status: I1 to I14 accepted 2026-12-25 (ADR 0016). Each confirmed invariant gets at least one property test
> in `programs/allowance-vault/tests/` that fails before the code exists.

| # | Invariant | How it's enforced | Test |
|---|---|---|---|
| I1 | No custody by us: no server key can move user funds | No instruction accepts a key of ours: funds move only on the spender's, sender's, guardian's or partner's signature | every instruction with a named signer fails for a stranger; the open ones move nothing to the caller |
| I2 | Released ≤ funded; per period, released plus pending ≤ cap | Amount counted against the cap at request; tracked funds kept in `Allowance`, not read from the token balance | at the cap passes, one unit more fails; a direct transfer changes nothing |
| I3 | A claim id releases at most once | State checked and changed in the instruction that moves the USDC | second capture and second release fail |
| I4 | Claims above threshold need the guardian's signature | Above the threshold a claim starts in `Requested`; only the recorded guardian can approve | capture without approval fails; amount or route differs from what the guardian signed |
| I5 | Only the sender changes rules; tightening applies at once, loosening after its delay. The guardian may cancel a queued loosening and undo a tightening, within the limits of ADR 0016 | Sender signature; tightening at once, loosening through `PendingChange` | one second before the delay fails, at the delay passes |
| I6 | Relayer sponsors only whitelisted instructions of this program | Claim rent comes from `RentReserve`; the fee payer is never a rent payer | claim works with zero SOL in the spender's wallet |
| I7 | Stablecoin leg stays offshore; INR payout is off-chain | design | n/a |
| I8 | No personal data on-chain | Accounts and events hold keys, amounts, codes, times and hashes only | review of the IDL |
| I9 | Integer base units, checked arithmetic, no floats | review + clippy | `[ ]` |
| I10 | Every money-moving instruction emits an event | Self-call event in every transition | each transition test reads its event |
| I11 | Every party can get their funds out of every state. The sender can revoke and withdraw the vault's USDC to the registered withdrawal account without the guardian, family, relayer or our backend. A guardian veto window or time lock expires on its own, so silence never freezes funds. | Withdrawal checks only the sender and the registered account; every pending state expires | withdraw in every claim state and under both pauses |
| I12 | Every account has a named payer and a named closing handler. Closing returns the rent to whoever paid it. | Table in `04-accounts.md` | closing returns the exact rent to the reserve |
| I13 | Claim ids come from a per-allowance counter that only goes up. Closing a claim account never makes its id reusable. | Claim address uses `next_claim`, which only goes up | a closed number cannot be created again |
| I14 | A partner claim's USDC leaves the vault only when the route's attester key captures an approved, unexpired claim of the current rules version, for its exact amount, to the route's recorded destination. The partner captures only an accepted mint into its own settlement account, and pays INR only to the payee in the claim's biller hash | Checks in the capture instruction | change the amount, route, destination, mint or signer; capture after expiry, a rules change or under a pause; mock partner refuses a foreign destination, a worthless mint, another payee and another amount |

Property-test idea: generate random sequences of fund / claim / approve / period-advance / rule
change, and assert I2–I5 and I11–I13 after every step.

## v2+ notes (2026-11-20, proposed)
- **I6** applies to whatever pays fees: Kora in the old design, a rate-limited serverless fee-payer
  function in the hosted demo. It sponsors fees for this program's instructions only.
- **I7** holds per route: the partner route keeps the stablecoin leg offshore; the `WALLET` route is
  a devnet demo and scenario B only, never part of a real India configuration.

### Off-chain invariants (slices 1–2)
Property tests (fast-check) assert these after every step of a random sequence of events and
faults (L1's workflow rules are covered by Temporal integration tests instead). Each gets a name and a failing test first.

| # | Invariant | Slice |
|---|---|---|
| L1 | Booked at most once: the ledger settles (books as paid) at most one payout per claim id, whatever the retries, crashes or duplicate events; any attempt to settle a second payout is refused. The workflow never pays again on an unknown outcome: only on "not found" after the waiting window, when no payout was ever named, with the same reference and key, and at most 3 pay calls in total, the first included. A partner paying twice on its own is caught by this check, not prevented; finding such payouts is reconciliation (FR-27 in slice 2, L6 in slice 3). Workflow rules are tested by Temporal integration tests (reworded 2026-12-07, OQ-12) | 1 |
| L2 | Every ledger transaction balances (debits = credits) and entries are append-only | 1 |
| L3 | An idempotency key replayed with a different request hash is rejected | 1 |
| L4 | Money is conserved as flows, per claim (reserved ends in exactly one of released (booked as paid), or returned to the period's unused cap when no payout happens (failed, declined or hold expired); a refund later moves a released amount to refunded) and per period (authorized = unused + reserved + released + refunded + fx_adjustment − restored, where `restored` gives the cap back after a refund that settles in the claim's own period, `refunded` never decreases, and unused ≤ authorized; requests keep unused ≥ 0, only a post-start `fx_adjustment` may push it below and then new reserves in that period are refused: ADR 0012 addendum 2026-12-09); no wording depends on where funds sit (ADR 0012) | 2 |
| L5 | A payout starts only on an unexpired quote no more than 1% worse for the family than the rate the family confirmed; an expired quote is re-quoted; a quote more than 1% worse holds the claim until re-confirmed, declined or the hold TTL ends (on decline or TTL the reserve returns to the unused cap). After the payout starts the partner honours the quote; any USDC difference is an `fx_adjustment` charged to the sender (ADR 0014, accepted 2026-12-09) | 2 |
| L6 | Chain, ledger and partner statement agree, or the reconciliation report names the mismatch | 3 |

### Agent invariants (slice 2b, proposed: ADR 0015)

| # | Invariant | Slice |
|---|---|---|
| L7 | A payout amount comes only from the parent's confirmed input, never from a model answer | 2b |
| L8 | A `deny`, including every model failure, never creates a claim | 2b |
| L9 | One request id of one sender creates at most one proposal and at most one claim, whatever the double submits, double approvals or restarts; the same id with other content is an error | 2b |
| L10 | Every proposal, refusals included, stores a decision; no payout starts until the `auto` or approved decision that permits it is stored | 2b |
| L11 | Approval names the newest decision of a waiting proposal and re-runs the gate; it permits only what that decision showed. A `deny` is final, and a new reason or period needs a new approval | 2b |
| L12 | `auto` only when the message names exactly the one member the model picked, or the parent picked a past paid and unreversed payment; the model never picks the route | 2b |

**L3 exception (decided 2026-12-22).** A reversal is identified by claim and partner payout id. A
retry with another reason or another current period is answered as a replay and books nothing.
- Reason: a live reversal's reason is not stored. A post-settlement adjustment does store it, so
  there a retry with another reason is refused.
- Current period: it is never compared, because a second trigger may arrive in a later period.

## Gaps found from the book (2026-11-04)

Source: *Building Financial Software on Solana* (MacCana, 2026). Notes are in
`colosseum/research_notes/Building Financial Software on Solana/`. All three rows are proposed until
planning confirms them.

- **I13 refines I3.** If a claim account is closed, the same seeds can create it again. A reused
  claim id could then release twice. The book's fundraiser guards against this with a counter of
  open receipts that must reach zero before close (ch 12). It also uses a counter for ordering
  (ch 5). So derive the claim address from a beneficiary counter that only increases.
- **I11 is missing from the draft.** Every participant must be able to get their assets out of
  every state (ch 6). The program must not depend on a silent admin or a silent oracle (ch 8,
  ch 10). Open question for an ADR: which handlers may run without the guardian's signature.
- **I12 conflicts with I6.** Whoever opens an account pays its rent and gets it back on close
  (ch 6). I6 says the relayer never funds account creation. Decide in an ADR who pays rent for
  claim accounts: the sender's vault, the beneficiary, or a sponsored allowlist.

# 0018 — Reading the chain, and starting payouts from it

- **Status:** accepted
- **Date:** 2026-12-25
- **Requirements:** FR-36, FR-37, OQ-27

## Context

Until now a fake source started payouts. From slice 3 an approved claim on chain does. Three things can go wrong:

- **We miss an event.** A claim is never paid, or a cancelled one keeps its reserve.
- **We believe a false event.** Anyone can create an allowance in our program, with any destination and any attester.
- **We act on something that later disappears.** Only finalized transactions are safe from that.

## Part A: reading (PR 6a)

1. **Only allowances we track are read.** Each has its own cursor. Tracking one checks that the account belongs to our program, sits at the address derived from its sender and id, and uses a mint we accept. A stranger's allowance is never read, so it cannot start anything.
2. **Finalized only**, in every call.
3. **From old to new.** The node lists signatures newest first. We page back to the cursor, collect the whole gap, then store from the oldest on. The events of one transaction and the new cursor are stored in one database transaction, and one process at a time works on an allowance.
4. **An answer we cannot use stops the run and moves no cursor:** a listed transaction the node cannot return, a malformed answer, an event we cannot decode, or a list that no longer holds the transaction we read last.
5. **What counts as an event.** An inner instruction to our program that starts with Anchor's event tag, in a transaction that succeeded. A failed one is passed without looking inside: anyone can send one that names an allowance. The program accepts such a call only with a signature from its own event address, so nobody else can fake one. Log lines are never read. Events of another allowance in the same transaction are left to that allowance's cursor.
6. **Safe to repeat.** The key is the signature, the outer instruction's index and the inner instruction's index. The same key with other content is an error: finalized history does not change. Events are never updated or deleted.
7. **How we notice a missed event.** A cursor alone can skip silently. So a sweep compares the stored events with the accounts themselves:
   - Read the allowance account and its open claims, catch up with the events, then read them again. If they changed in between, try again later.
   - The number of claims, the rules version, the tracked funds and the state of each open claim must match what the events say. A closed claim has no account, so its closing event says in which state it ended.
   - There must be exactly one creation of the allowance, or the start of its history is missing.
   - On a mismatch, or when the last transaction we read is gone from the list, read the allowance's whole history once more. If it still does not match, mark the allowance as **not trusted** until a later sweep matches. No payout starts for it, and the operator sees it. An event we cannot read, or two contents under one key, also ends the trust at once.
   - It cannot notice a missing event that changes none of these, such as a queued change, an added route or a withdrawal of rent. Code that needs those reads the accounts, not the events.
8. **The node must keep history.** At startup the reader checks the genesis hash against the configured one, and that the node can still return a finalized transaction much older than its short-term memory. If not, it refuses to run. The database remembers the genesis hash, so a cursor from one cluster is never used on another.
9. **Order.** Within one slot we do not rely on the order the node reports. A claim's state is worked out from the set of its events, not from their sequence.

## Part B: paying (PR 6b)

1. **Claim id.** The partner knows a claim by its address. The ledger keeps its UUID key: the first 128 bits of `sha256("allowance-vault:claim:" + address)`, marked as UUID version 8. It is always the same for an address, and finding another address with the same id is not practical.
2. **Scope.** The ledger scope is the allowance address and the claim's period index. The program sets the period; off-chain code only reads it.
3. **When a payout starts.** The claim has a finalized `ClaimApproved` and no later ending, the allowance is tracked and trusted, and the route is our partner's: its attester key and its settlement account, from configuration. The allowance's events and accounts were last found to agree less than 15 minutes ago, and we hold payee details with the claim's biller hash. What was already started is asked of the workflow and the ledger, not remembered separately, so a crash between reading and starting loses nothing and starts nothing twice. A claim that the ledger knows beyond `requested` is never started again.
4. **The partner captures, then pays.** The pay call carries the claim's address, as its reference, and the payee's details with the salt. The partner makes its five checks (ADR 0016) against the chain, captures through `land`, waits for `landed`, and only then pays INR. `unknown` is never treated as "not captured".
5. **Who expires a claim.** Our server, some minutes after the expiry, with a key that holds only SOL for fees. Anyone may send it, so it needs no trust, and if our server is down anyone else can.
6. **Who returns the reserve.** Only a finalized `ClaimRejected`, `ClaimCancelled`, `ClaimExpired` or `ClaimRefunded` returns it. Only the payout workflow does so, and it waits for the ending as long as it takes. A workflow that stopped with the reserve held stopped for a person, for example on a signed `paid` for a cancelled claim: the consumer reports it and moves no money. A declined rate therefore no longer returns the reserve at once.
7. **Capture wins a race.** If the capture lands before a cancel, the claim is released and the payout goes on.

### How the partner works (added for PR 6b)

- **A pay call returns at once.** The partner makes its checks, spends the quote and saves the payout as `pending` in one step. From then on the quote's price holds, so "quote expired" can no longer be answered. The capture runs in the background.
- **Each next step is decided from two facts only:** the partner's own payout status, and the claim's state at finalized commitment.

| Payout     | Claim on chain                                | Step                             |
| ---------- | --------------------------------------------- | -------------------------------- |
| `pending`  | `Approved`                                    | capture                          |
| `pending`  | `Released`                                    | pay INR once: `paid` or `failed` |
| `pending`  | `Rejected`, `Cancelled`, `Expired`, or closed | `failed`; nothing was taken      |
| `paid`     | `Released`                                    | `confirm_payout`                 |
| `failed`   | `Released`                                    | `fail_payout`                    |
| `failed`   | `PayoutFailed`                                | `refund_claim`                   |
| `reversed` | `Released`, `PartnerConfirmed`                | `refund_claim`                   |

- **A timeout or a crash needs no special path.** The partner looks at the claim again. Sending a step twice is safe, because the program accepts each step once. So the landing record may live in memory here; a lost one costs a fee, never money.
- **Only the partner's key can capture,** so `Released` means that the partner itself has the USDC. If it is `Released` and the partner has no payout for it, the partner has lost its memory and may already have paid: it refuses, and a person decides. This needs one partner process on one node; a real partner would keep its payouts in a database.
- **A pay call for a claim that is over, or past its expiry,** gives a payout saved as `failed`: nothing was taken and nothing will be.
- **A reversal after the claim account was closed** cannot use `refund_claim`. The partner reports it. A person first checks on chain whether an earlier refund landed; if not, the USDC goes back as ordinary funding (ADR 0016).
- **A claim account that is missing** gets "not yet": it can mean that the partner's node is behind. If the claim was closed before the first pay call, our workflow learns it from the chain's events and ends the payout itself.
- **One payout per claim address, whatever key or mode is used.** A `failed` one is not tried again.
- **Biller hash:** `sha256("allowance-vault:biller:v1" + 0x00 + salt + details)`, with a random 32-byte salt per claim and the details as UTF-8. The salt has a fixed length, so no two pairs give the same input.
- **Payee details are personal data.** They go from our database to the partner in the pay call. They are never on chain, in a log, in an error, or in the workflow's history.

## Consequences

- A missed event is found by the next sweep, not only when somebody complains.
- A stranger can mention a tracked allowance in many transactions of their own and slow the reader down. They cannot make it believe anything. If it happens, it costs RPC calls and delay.
- One node is trusted to tell the truth, as in ADR 0017. The sweep asks the same node, so it finds gaps, not lies.
- Every program upgrade that adds or changes an event needs the reader updated first, or the reader stops.

## Rejected

- **Subscriptions (websocket) as the source.** They drop events on every reconnect. They may later wake the poller sooner.
- **Reading by program id.** Strangers' allowances would fill our database, and one cursor would block everybody.
- **A sequence number in every event.** It would show gaps directly, but it means changing the program and its tests. The sweep needs no change.

# 0016 — The on-chain program: vault, claims and how a payout is captured

- **Status:** accepted
- **Date:** 2026-12-25

## Context

ADRs 0001 to 0010 were written before the off-chain side existed. Building it settled some points and
contradicted others. This ADR fixes the program that slice 3 builds. Where it differs from an
earlier ADR, it wins; the last section lists the differences.

The hardest conflict was the exchange rate. Off-chain, a claim whose rate moved too far is held, and the
family can decline (ADR 0014). If the program had already sent the USDC to the partner by then,
declining could not give it back.

## Options

**Where funds sit**

1. **A vault owned by our program** (ADR 0002, option 3).
2. Squads policies with our program as a hook (option 5). Funds never enter our program, but it needs
   an SDK that was not published when we checked, and a proof that each hook call belongs to the right account.

**When a partner claim's USDC leaves the vault**

1. When the claim is approved. Simple, but it comes before the rate is agreed.
2. When our server says so. Our server would then hold a key that moves funds (I1).
3. **When the partner takes it, with the key registered on the route.**

## Decision

**Our own vault, and the partner captures.** An approved claim works like a card authorisation: it
sets money aside, and the partner captures it once the rate is agreed.

```mermaid
stateDiagram-v2
  [*] --> Requested: request, above the threshold
  [*] --> Approved: request, partner route, up to the threshold
  [*] --> Released: request, wallet route, up to the threshold
  Requested --> Approved: guardian approves, partner route
  Requested --> Released: guardian approves, wallet route
  Requested --> Rejected: guardian rejects
  Approved --> Released: partner captures
  Requested --> Cancelled: sender or spender cancels, or the rules changed
  Approved --> Cancelled: sender or spender cancels, or the rules changed
  Requested --> Expired: 24 h passed
  Approved --> Expired: 24 h passed
  Released --> PartnerConfirmed: partner signs the receipt
  Released --> PayoutFailed: partner reports a failure
  Released --> Refunded: partner returns the USDC
  PayoutFailed --> Refunded: partner returns the USDC
  PartnerConfirmed --> Refunded: a later reversal
```

### Accounts

One allowance has one sender, one spender, one mint and one vault.

| Account         | Holds                                                                                                                                                                                                                      |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Allowance`     | sender, spender, guardian, mint, withdrawal account, rules and their version, period anchor and length, amount used this period, tracked funds, next claim number, the one pending claim, when a resigning guardian leaves |
| `Vault`         | the USDC. Its authority is the allowance's address                                                                                                                                                                         |
| `Route`         | kind, destination token account, attester key (partner routes), active or not. **Never edited:** a change is a new route                                                                                                   |
| `Claim`         | number, route, amount, period, rules version, biller hash, state, expiry. Its terms never change                                                                                                                           |
| `PendingChange` | at most one queued loosening, with the time it may apply                                                                                                                                                                   |
| `RentReserve`   | SOL from the sender, which pays for claim accounts                                                                                                                                                                         |
| `Config`        | the level-2 pause and who may set it                                                                                                                                                                                       |

- The sender is any address that can sign. It can be a Squads vault, but nothing needs Squads, and slice 3 does not test it.
- The claim's on-chain address is the claim id for the ledger and the partner.
- The guardian is never the spender or the sender. Every instruction that sets one of the three checks this.
- The withdrawal account is recorded as a wallet, and USDC goes to that wallet's associated token account. If it was closed, anyone can create it again.
- Neither the withdrawal account nor a route's destination can be the vault itself.
- The biller hash covers the payee's details and a random salt made for that claim. Without the salt, a phone or account number could be guessed from the hash.
- The mint is fixed at creation and must belong to the classic Token program. Token-2022 is refused.
- The first routes are added without a delay, but only until the first funding. Only the sender can make that first funding, so a stranger cannot end the setup early.

### Claims

- **Who asks:** the spender or the sender, under the same rules.
- **At request:** neither pause is on, the route is active, nothing else is pending, the amount is
  above zero, fits what is left of the cap, and is covered by the vault's tracked funds. The amount
  counts against the cap from this moment.
- **The period** is the one at request, even if capture comes later. A claim that is rejected, cancelled,
  expired or refunded gives its amount back once, and only while that period is still the current one. `PayoutFailed` gives
  nothing back: the USDC is still with the partner until it is refunded.
- **Expiry:** 24 h after the request. The guardian's approval starts a new 24 h, so the partner always has time.
- **Above the threshold** the guardian must approve. With no guardian, such claims are refused.
- **Approval** is stored in the claim itself. A claim's terms and routes never change and a number is never reused, so
  the approval cannot be moved to anything else. The guardian also signs the amount, route and biller hash they
  were shown, and the program compares them.
- **A rules change makes a pending claim unusable at once:** approve and capture compare the version, and also check
  both pauses, the expiry and that the route is active. Anyone can then mark it
  `Cancelled`. Expiry works the same way.
- **Wallet route:** the USDC moves in the same instruction that passes the last check.
- **Partner route:** only the route's attester key can capture, only the exact amount, and only to
  the route's destination. The partner captures when our workflow asks it to pay, which is after the rate check.
- **Refund:** the partner's key returns the exact amount to the vault, once. Confirm, fail and refund work whatever
  happened since to the route, the rules or the pauses, so a released claim can always be finished.

### What the partner must check

Anyone can create an allowance and write any destination and any attester key into a route. The program
cannot know which account is really the partner's. Our server could also lie about whom to pay. So the partner trusts only its own configuration and the claim it reads
from the chain at finalized commitment:

1. Captures only for our program, for a mint it accepts, with its own attester key, and into **its own** settlement account.
2. Pays INR only after its capture is finalized, never on a confirmed one.
3. Never answers "quote expired" once a capture was sent and might still land: our workflow reads that as "nothing was taken".
4. After a timeout, looks up its own earlier capture before trying again.
5. Pays only the payee whose details and salt match the claim's biller hash, for a quote whose USDC amount equals the claim's amount,
   and at most once per claim address.

Our indexer applies the first check too, so a fake allowance never starts a workflow.

### Rules and delays

| Change                                                                                                 | When it applies                                                                                                                |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Lower cap, lower threshold, disable a route, revoke the spender, pause                                 | at once                                                                                                                        |
| Raise cap, raise threshold, add a route, set a new spender, resume, add a guardian where there is none | after 1 day                                                                                                                    |
| Remove or replace the guardian, change the withdrawal account                                          | after 7 days, each queued alone                                                                                                |
| Guardian resigns                                                                                       | after 7 days, kept outside the queue; only the guardian can take it back; dropped if the guardian is removed or replaced first |

- The sender and the guardian can each cancel a queued change. The exception: the guardian cannot cancel their own removal or
  replacement, or they could never be removed. That is why such a change is always alone: nothing else
  can hide behind it.
- Any tightening or undo drops a queued 1-day change, so an old "raise the cap" cannot undo a later emergency cut.
  The 7-day changes stay queued.
- **Period length and anchor never change.** A shorter period with the same cap pays out more, not less, so it
  is not a tightening. A sender who wants another length creates a new allowance.
- **Guardian undo:** once, within 7 days of the first tightening the guardian can restore the cap, threshold and
  pause state from before it, and nothing beyond that. It does not restore a revoked spender key or a disabled route, because those
  may have been switched off for being compromised.
  A later tightening within those 7 days neither restarts them nor replaces what the undo restores. After they end, or after an undo, the next tightening starts fresh. Any queued change that applies ends the undo, so a new guardian cannot use one from before their time.
- Every change, the undo included, raises the rules version. It never goes back, so a claim that became unusable stays so.
  A resignation raises it only when the guardian actually leaves. Otherwise a guardian could stop every claim by resigning and taking it back.

### Getting money out

- The sender can withdraw at any time, in any state, also while paused, but only to the registered withdrawal account.
  A pending claim does not block it; if too little is left for that claim, the rules version goes up and the claim is dead for good.
- Withdrawal may take everything in the vault, including tokens sent to it directly. Those never raise what claims may use, and a withdrawal
  takes them first: afterwards tracked funds are the smaller of what they were and what the vault holds.
- **Level-2 pause** stops request, approve and capture, nothing else. Only the program's upgrade authority can create `Config`, and without `Config` those three fail. The pause lasts at most 3 days and cannot be set again until 1 day after it ends.

### Rent and closing

- Claim accounts are paid from the sender's `RentReserve` and return their rent to it. The fee payer pays fees only.
- Queuing a new route also collects that route's rent, so whoever applies it pays only the fee.
- Someone can send a little SOL to a future address of ours to make its creation fail. Every account we create must accept an address that already holds SOL.
- Anyone can close a claim that is rejected, expired, cancelled or refunded, or a released wallet claim. A partner-confirmed claim
  can be closed 30 days after release, so a reversal can still be booked. A later reversal is paid in as ordinary funding. A released or failed partner claim stays open until it is confirmed or refunded.
- Closing never frees the number.

### Limits and events

- Every parameter is bounded when written. A `demo` build feature lowers the minimum period and every waiting time above to minutes; nothing else
  differs, and a deployed program states which build it is.
- Every transition, funding, withdrawal and rule change emits an event through a self-call, not only a log line, because logs can be cut off.
- Every instruction about an allowance names that allowance, even one that only touches a claim. A reader that follows the allowance's address would otherwise miss it (ADR 0018).

## Consequences

- **If our server is taken over,** it can delay payouts, and it can ask the partner to pay at a rate the family has not agreed to. It cannot change
  who is paid, the USDC amount or how often. It holds no key the program accepts.
- **If the partner's key is stolen,** it can capture claims that are already approved, for their exact
  amount, to the partner's own registered account. The rate check can be skipped that way.
- **If the spender's key is stolen,** it can spend up to the cap through the registered routes, with the guardian above the threshold.
- **If the sender's key is stolen,** it can freeze the allowance or withdraw to the registered account. Anything looser waits
  and can be cancelled by the guardian. The exception is a change to the guardian: only the sender can cancel that, so the 7 days are the protection.
- **A program bug is our risk now:** the vault holds funds until release. So the upgrade authority is a named multisig and withdrawal never pauses.
- **The partner's five checks are part of the safety, not of the program.** A partner that skips the first can be cheated by a stranger. One that skips the fifth can be made to pay the wrong person by whoever controls our server.
- After a declined rate our server cannot cancel the claim itself; the sender or spender signs that, or it expires. The ledger returns the money to the allowance only after a finalized `Cancelled` or `Expired`. A capture that wins the race is booked as released.
- The payout workflow starts from `ClaimApproved`, and the mock partner captures on chain before it pays INR.

## Not in slice 3

- Squads policies and top-ups, and the elder-guardian scenario (its expiring veto, OQ-15).
- Plain-words requests (ADR 0015) stay off chain: a claim needs the sender's or spender's signature, and the wallet screens come in slice 4.

## What this changes in earlier ADRs

| ADR        | Change                                                                                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0002       | Option 3 is chosen. No Squads top-up in slice 3                                                                                                                          |
| 0004       | Replacing a guardian waits 7 days, not 48 h. Approval is stored in the claim instead of a hash. Only the final veto is built                                             |
| 0006       | Partner claims stop at `Approved` until captured. `Refunded` is new. One claim counter per allowance                                                                     |
| 0007       | Period length is fixed. The withdrawal account waits 7 days. The undo has a time limit and leaves out keys and routes                                                    |
| 0010       | The attester key also captures, under the five partner checks, and the partner acts on `ClaimApproved` instead of `ClaimReleased`. Replacing it means adding a new route |
| 0011, 0014 | The workflow starts from the approval. The USDC has not left the vault while a rate is held. The hold ends no later than the claim's expiry                              |

## What would change this

A partner that cannot sign Solana transactions (then a capture key per route with its own limits), or legal advice against holding funds in a program.

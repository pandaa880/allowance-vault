# 04 — Accounts and signers

> Status: matches the program as built in slice 3 ([ADR 0016](adr/0016-on-chain-vault-and-claims.md)) and the app
> decided for slice 4 ([ADR 0020](adr/0020-app-and-hosted-demo.md)). Earlier versions with Squads and
> Kora are in the git history.

## Accounts

Seeds, payers and closing (ADR 0016). Sizes so far, in bytes with the discriminator: `Allowance` 310, `Route` 109, `Vault` 165, `Claim` 228,
`Config` 57, `PendingChange` 124.

| Account         | Owner program | Seeds                      | Rent paid by                                           | Closed by                                                                        |
| --------------- | ------------- | -------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `Config`        | ours          | `config`                   | deployer                                               | never                                                                            |
| `Allowance`     | ours          | `allowance`, sender, id    | sender                                                 | not in slice 3                                                                   |
| `Vault`         | Token         | `vault`, allowance         | sender                                                 | not in slice 3                                                                   |
| `Route`         | ours          | `route`, allowance, number | sender (for a queued route: when it is queued)         | not in slice 3: a claim may still refer to it                                    |
| `Claim`         | ours          | `claim`, allowance, number | `RentReserve`                                          | anyone, once final (timing in ADR 0016); rent returns to the reserve             |
| `PendingChange` | ours          | `change`, allowance        | sender; for a route it also holds the new route's rent | apply, cancel, or a tightening or undo that drops it; rent returns to the sender |
| `RentReserve`   | System        | `rent`, allowance          | sender                                                 | sender withdraws the SOL at any time                                             |

`Allowance` also records the kind of the queued change, so an instruction that has to drop it cannot
be given none, and the undo snapshot (cap, threshold, paused and the time of the first tightening).
`PendingChange` holds the kind with its new values, `queued_at` and `applies_at`.

## Who signs what

The fee payer also signs every transaction and has no rights in the program.

| Instruction                    | Signer                                                    | Moves USDC                                     |
| ------------------------------ | --------------------------------------------------------- | ---------------------------------------------- |
| create allowance, first routes | sender                                                    | no                                             |
| fund                           | whoever funds                                             | into the vault                                 |
| withdraw                       | sender                                                    | to the registered withdrawal account           |
| request claim                  | spender or sender                                         | wallet route up to the threshold: to the route |
| approve claim                  | guardian                                                  | wallet route: to the route                     |
| reject claim                   | guardian                                                  | no                                             |
| cancel claim                   | sender or spender; anyone after a rules change            | no                                             |
| expire claim, close claim      | anyone                                                    | no                                             |
| capture                        | the route's attester                                      | to the route                                   |
| confirm or fail payout         | the route's attester                                      | no                                             |
| refund                         | the route's attester                                      | back into the vault                            |
| tighten, queue a change        | sender                                                    | no                                             |
| apply a change                 | anyone, after the delay                                   | no                                             |
| cancel a change                | sender or guardian; only the sender for a guardian change | no                                             |
| undo a tightening              | guardian                                                  | no                                             |
| resign, take it back           | guardian                                                  | no                                             |
| finish a resignation           | anyone, after the delay                                   | no                                             |
| set or lift the level-2 pause  | the pause authority in `Config` (a multisig)              | no                                             |

## Architecture

Trusted: this program's rules and whoever can update it, the sender's key, the guardian's key.
Untrusted: every page and server of ours, the sponsor, the chain reader, the RPC node. The partner is
trusted to pay the INR, and holds no power over other claims.

```mermaid
flowchart LR
  subgraph Browser["Browser: one key per role"]
    S[Sender]
    F[Family]
    G[Guardian]
    A[Audit, no key]
  end
  subgraph Server["Our server: no key the program accepts"]
    SP[Sponsor: pays fees only]
    RD[Read function]
  end
  subgraph Program["allowance_vault on Solana"]
    AL[(Allowance: rules)]
    CL[(Claim)]
    V[(Vault: USDC)]
  end
  W[(Family wallet)]
  subgraph Partner["Partner route, local demo"]
    CR[Chain reader] --> WF[PayoutWorkflow and ledger]
    WF --> P[Partner, mock]
  end
  S -- signed --> SP
  F -- signed --> SP
  G -- signed --> SP
  SP --> AL
  SP --> CL
  CL -- wallet route --> V --> W
  P -- captures an approved claim --> CL
  V -- partner route --> P
  CL -. finalized events .-> CR
  CL -. events .-> RD --> A
```

## A claim's life

```mermaid
stateDiagram-v2
  [*] --> Requested: above the threshold
  [*] --> Approved: partner route, up to the threshold
  [*] --> Released: wallet route, up to the threshold
  Requested --> Approved: guardian approves, partner route
  Requested --> Released: guardian approves, wallet route
  Requested --> Rejected: guardian rejects
  Requested --> Cancelled
  Requested --> Expired
  Approved --> Released: partner captures the USDC
  Approved --> Cancelled
  Approved --> Expired
  Released --> PartnerConfirmed: INR paid
  Released --> PayoutFailed: INR not paid
  Released --> Refunded: partner returns the USDC
  PayoutFailed --> Refunded: partner returns the USDC
  PartnerConfirmed --> Refunded: a later reversal
```

`Cancelled` is by the sender or the spender, or by anyone after a rules change. `Expired` is 24 hours after
the request, or after the approval. A wallet claim is final at `Released`.

## A large claim on the partner route

```mermaid
sequenceDiagram
  autonumber
  actor F as Family
  actor G as Guardian
  participant V as Program
  participant W as PayoutWorkflow
  participant P as Partner (mock)
  F->>V: request_claim (240 USDC, biller hash)
  V-->>G: waits for approval
  G->>V: approve_claim (same amount, route, biller hash)
  V-->>W: ClaimApproved, once finalized
  W->>W: reserve the amount, check the rate
  W->>P: pay this claim
  P->>V: capture_claim
  V->>P: 240 USDC to the partner's recorded account
  P->>P: wait until final, then pay the INR (simulated)
  P->>V: confirm_payout (receipt hash)
```

## Scenario B (second demo) — US elder money guardian

Same program, different role mapping. Design rule: the program knows **owner**, **spender**,
**guardian** and **payee routes**, never "India" or "US"; the market lives in the payout adapter.

| Role                  | Scenario A, India (primary)           | Scenario B, US elder                                                           |
| --------------------- | ------------------------------------- | ------------------------------------------------------------------------------ |
| Funds owner           | Sender (NRI)                          | Parent, own vault                                                              |
| Spender               | Family member files claims            | Parent pays own bills                                                          |
| Guardian              | Independent co-signer above threshold | Adult child: approve, reject or delay; never moves funds or edits payees alone |
| Payout adapter (mock) | Offshore partner → licensed INR rail  | US card issuer or ACH bill-pay partner                                         |
| Spender holds USDC?   | Not on the partner route              | Yes, adult in the US, hidden behind the app                                    |

With the rules as built: a new payee waits 1 day, removing the guardian waits 7 days, and a payment
above the threshold needs the guardian. So "move 5,000 to a safe account now" cannot leave the vault
at once. Two parts are not built: a guardian's "no" that expires (OQ-15), and alerts that reach
someone who does not have the app open.

**Open design tensions (ADRs needed, security reasoning):**

1. **Invariant 11 vs scams.** "Owner can always withdraw" is exactly the scam path. Proposal:
   owner withdrawal goes only to a pre-registered own account; anything else is a new payee with
   the delay and guardian rule.
2. **Guardian can be the abuser.** A relative guardian must never redirect or withdraw. Proposal:
   guardian can only reject or delay, and a rejected payment can be resubmitted after a longer
   delay without the guardian, so an active veto can't freeze the owner forever.
3. **Coerced rule changes.** Removing the guardian or raising caps goes through a timelock with an
   alert, not instant.
4. **Spender = owner in B, spender = beneficiary in A.** Model one `spender` role in the claim
   state machine so both scenarios share handlers.

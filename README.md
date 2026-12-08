# Family Allowance Vault

Send a monthly USDC allowance to family, with rules they can see and you can trust: monthly caps,
spending categories, time-locked releases, a guardian for large claims, and receipts on Solana.
Family members don't need SOL to claim.

> **Status (Dec 2026):** slice 1 released as `v0.1.0`: the off-chain payout path (ledger, payout
> workflow, mock partner) is built and tested. The Solana program is still Anchor's template.
> Devnet and test tokens only. The INR payout partner is a mock; nothing here moves real money.

## How it works
A claim names one of two payout routes, under the same caps, periods and guardian:
- **Wallet route:** the program checks the rules and sends USDC straight to the family member's wallet.
- **Partner route:** USDC goes to a licensed payout partner (mocked here), which pays INR. A payout
  workflow and a double-entry ledger make sure our side pays each claim once and books it at most
  once (details below).

Funds stay with the sender in a Squads smart account, or in a program vault; that choice is made when
the on-chain part is built ([ADR 0002](docs/adr/0002-where-funds-sit.md)). Every release emits an
event, and an audit view shows the full history to both sides.

## Slice 1: paid exactly once
A payout crosses two systems that cannot commit together: our ledger and the partner's bank. The
dangerous case is the partner taking the money and the reply getting lost. Paying again blindly can
pay twice; giving up can leave the family unpaid while the money has gone.

`PayoutWorkflow` runs one durable workflow per claim on Temporal (a workflow engine that resumes a
process after a crash). A fresh claim is paid straight away; after any reply it did not get, the
workflow asks the partner what happened before it would ever pay again. The design is in
[ADR 0011](docs/adr/0011-off-chain-payout-architecture.md) (ADR = architecture decision record).

Terms used below: `ClaimReleased` is the event that says a claim is approved for payout. The ledger
**reserves** a claim's amount, then either **settles** it (the payout is booked as paid) or
**releases the reserve** (the amount goes back to the month's cap). An **idempotency key** is a
fixed ID sent with every pay call for a claim, so the partner can recognise a repeat.

```mermaid
sequenceDiagram
  participant S as ClaimReleased source
  participant W as PayoutWorkflow (one per claim)
  participant L as Ledger (Postgres)
  participant P as Partner (mock)
  S->>W: start payout-claimId (a duplicate start is rejected)
  W->>L: read the claim status, reserve the amount
  Note over W,L: already paid or over the cap: stop here, nothing is paid
  W->>P: pay (reference = claim id, same idempotency key every time)
  alt no clear answer: reply lost, timeout, 5xx, pending, worker killed
    W->>L: mark the outcome unknown (money stays reserved)
    loop until the partner gives a final answer
      W->>P: what happened to this reference?
      opt not found after the waiting window, no payout seen, fewer than 3 pay calls
        W->>P: pay again (same reference and key)
      end
    end
  end
  alt paid
    W->>L: settle (booked as paid)
  else failed
    W->>L: release the reserve (back to the month's cap)
  else 3 pay calls used, or an answer that makes no sense
    W->>L: nothing booked, money stays reserved, a person decides
  end
```

**What slice 1 guarantees** ([invariants L1–L3](docs/05-invariants.md)):
- **The workflow never pays again on an unknown outcome.** It pays again only when the partner
  says "not found" after a waiting window (15 minutes by default) and has never named a payout for
  the claim, with the same reference and key. It makes at most 3 pay calls in total, the first
  included; after that, or on an answer that makes no sense (for example a payout for another
  amount), it stops with the money still reserved and a person decides.
- **The ledger books at most one payout per claim (L1).** If anything tries to settle a second
  payout for the same claim, the ledger refuses it. Every posting balances and nothing is ever
  edited or deleted (L2). Reusing an idempotency key with different details is refused (L3).
- **A duplicate or lost `ClaimReleased` event pays nothing extra.** A second start for the same
  claim is rejected; if Temporal has already deleted the old run, the new run reads the claim's
  status and stops before paying. A dropped event pays nothing, and delivering it again pays once.

**What it assumes and does not cover:**
- **The partner behaves as documented:** it honours idempotency keys and references and ends each
  payout as `paid` or `failed` (it may stay pending for a while). From slice 2 it also signs its
  webhooks. Its own faults, such as paying twice on its own or reporting a payout it never made,
  are out of scope. One test shows the backstop: when the mock forgets a reference and pays twice,
  the second payout's settle is refused. Nothing in slice 1 looks for such extra payouts; the
  reconciliation report against the partner's statement comes in slice 2.
- **Events come from a fake source.** The on-chain program and the indexer that reads its events
  arrive in slice 3.
- **The tests stop the worker, not the infrastructure:** losing the Temporal server, losing
  Postgres, or a network split between them is not tested. Waiting windows are shortened to
  seconds in tests.
- Webhooks (slice 2), clock skew and load.

**Tested by** 12 integration tests on a real Temporal dev server and Postgres
([`exactly-once.test.ts`](packages/payout-workflow/test/integration/exactly-once.test.ts)),
including one that force-kills the worker process (SIGKILL) right after the partner has taken the
money.

Demo video: `[YOU: link]`

## Roadmap
1. **Paid exactly once** (off-chain): ledger, payout workflow, mock partner. Released as `v0.1.0`.
2. **Failure catalogue, FX and reversals.**
3. **Real chain:** Anchor program, wallet route, indexer.
4. **Product and hosted demo** on devnet.

## Repo layout
```text
packages/ledger/            double-entry Postgres ledger, claim status history
packages/payout-workflow/   Temporal payout workflow (one per claim)
packages/mock-partner/      mock licensed payout partner with fault knobs and signed webhooks
packages/events/            ClaimReleased contract and a fake source (the indexer replaces it in slice 3)
programs/allowance-vault/   Anchor program (template until slice 3)
app/                        web app (slice 4)
docs/                       problem, options, ADRs, invariants, threat model, build log
```

## Build and test
The off-chain packages need Node 24, pnpm 12 and Docker:
```sh
pnpm install
docker compose up -d --wait    # test Postgres
pnpm test
pnpm run typecheck && pnpm run lint && pnpm run format:check
```
The payout workflow tests start a local Temporal dev server. The SDK downloads it on the first run;
to use an installed Temporal CLI instead, set `TEMPORAL_CLI_PATH` (for example
`TEMPORAL_CLI_PATH=$(which temporal) pnpm test`).

The Anchor program needs Anchor CLI 1.2.1 and Solana CLI 4.3.x:
```sh
anchor build      # first run downloads crates
cargo test        # LiteSVM tests
```

## Releases
One release per slice, one version for the whole repo, `0.x` until the hosted demo (slice 1 →
`v0.1.0`). Feature PRs are squash-merged into `develop`. At the end of a slice, `develop` is
merged into `main` (a merge commit, so each change keeps its own commit); release-please then
opens a release PR with the version bump and `CHANGELOG.md`, and merging it tags the release.

## How this is built
Design first, in public: each decision is an ADR in [`docs/adr/`](docs/adr/README.md). AI tools help
build it (there is no AI in the product); [`docs/BUILD-LOG.md`](docs/BUILD-LOG.md) records what AI
did and what was decided or changed by hand.

## License
Apache-2.0 — see [LICENSE](LICENSE).

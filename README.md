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
  workflow and a double-entry ledger make sure each claim is paid exactly once.

Funds stay with the sender in a Squads smart account, or in a program vault; that choice is made when
the on-chain part is built ([ADR 0002](docs/adr/0002-where-funds-sit.md)). Every release emits an
event, and an audit view shows the full history to both sides.

## Slice 1: paid exactly once
A payout crosses two systems that cannot commit together: our ledger and the partner's bank. The
dangerous case is the partner taking the money and the reply getting lost. Retrying blindly can pay
twice; giving up can leave the family unpaid while the money has gone.

`PayoutWorkflow` ([ADR 0011](docs/adr/0011-off-chain-payout-architecture.md)) runs one Temporal
workflow per claim and never repeats a pay call it did not hear back from. It asks the partner first.

```mermaid
sequenceDiagram
  participant S as ClaimReleased source
  participant W as PayoutWorkflow (one per claim)
  participant L as Ledger (Postgres)
  participant P as Partner (mock)
  S->>W: start payout-claimId (duplicates rejected)
  W->>L: read claim status, reserve the amount
  W->>P: pay (reference = claim id, same idempotency key every time)
  alt reply lost, timeout or worker killed
    W->>L: mark payout_unknown (money stays reserved)
    loop until the partner answers
      W->>P: what happened to this reference?
    end
  end
  alt paid
    W->>L: settle: reserved → released
  else failed
    W->>L: release: reserved → back to the period's cap
  end
```

**What slice 1 guarantees** ([invariants L1–L3](docs/05-invariants.md)):
- **The workflow never repeats a pay call on an unknown outcome.** It repeats one only when the
  partner says "not found" after a waiting window, with the same key and reference, and at most
  3 times in total; past that a person decides, with the money still reserved.
- **The ledger books at most one payout per claim.** A second payout's settle is refused and the
  claim stops for a person (L1). Every posting balances and nothing is ever edited or deleted (L2).
  Replaying an idempotency key with a different request is refused (L3).
- **A duplicate or lost `ClaimReleased` event pays nothing extra:** a second start for the same
  claim is rejected, and a redelivery after a loss pays once.

**What it does not cover yet:**
- A partner that pays twice on its own (for example after losing its idempotency record) is
  caught when the second payout's settle is refused, not prevented; reconciliation against the
  partner's statement is slice 2.
- A partner that lies (`paid` without paying, or the reverse).
- Losing the Temporal server, losing Postgres, or a network split between them: the tests kill
  the worker, not the infrastructure. A server-restart test is planned for slice 2.
- Signed webhooks from the partner, partner key expiry after 24 h, clock skew and load.

**Tested by** 12 integration tests on a real Temporal dev server and Postgres
([`exactly-once.test.ts`](packages/payout-workflow/test/integration/exactly-once.test.ts)),
including one that SIGKILLs the worker process right after the partner has taken the money.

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

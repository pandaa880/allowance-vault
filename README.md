# Family Allowance Vault

Send a monthly USDC allowance to family, with rules they can see and you can trust: monthly caps,
spending categories, time-locked releases, a guardian for large claims, and receipts on Solana.
Family members don't need SOL to claim.

> **Status (Dec 2026):** slices 1 and 2 are released (`v0.2.0`): the off-chain payout path, with
> webhooks, reversals, FX quote and hold, reconciliation and property tests, is built and tested.
> Slice 2b, payouts asked for in plain words, is built and not released yet.
> The Solana program is still Anchor's template. Devnet and test tokens only. The INR payout
> partner is a mock; nothing here moves real money.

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
- Clock skew and load.

**Tested by** 12 integration tests on a real Temporal dev server and Postgres
([`exactly-once.test.ts`](packages/payout-workflow/test/integration/exactly-once.test.ts)),
including one that force-kills the worker process (SIGKILL) right after the partner has taken the
money.

## Slice 2: rates, reversals and checking the books
Paying once is not enough. The rupee rate can move before the partner pays. A paid payout can come
back. Our books and the partner's can still disagree.

```mermaid
flowchart TD
  Q[Quote bound to the claim] --> B{New rate within 1% of the confirmed rate?}
  B -- yes --> P[Pay the partner with that quote]
  B -- no --> H[Hold: nothing is sent]
  H -- reconfirm --> Q
  H -- decline or 24 h --> F[Release the reserve]
  P --> W[Signed webhooks and polling]
  P -- signed reversed webhook --> R[ReversalWorkflow books the refund]
  S[Partner statement] --> C[Reconciliation report]
  L[Ledger] --> C
  C -- "--apply: verified match" --> A[Mark the claim settled]
  C -- "--apply: missed reversal" --> R
```

- **Webhooks.** The mock partner signs them (Standard Webhooks, HMAC). The receiver checks the
  signature and that the claim, amount and currency match. A webhook is a hint: after `paid`, the
  workflow still asks the partner, and checks that the payout used the bound quote.
- **FX quote and hold** ([ADR 0014](docs/adr/0014-fx-quote-policy.md), L5). The family's confirmed
  rate sets a band: a new rate may be at most 1% worse. An expired quote is replaced. Outside the
  band the claim is held until the family reconfirms or declines, or 24 hours pass.
- **Reversals** ([ADR 0012](docs/adr/0012-ledger-model.md)). One workflow per reversed payout. The
  refund is booked once, in one database transaction. The month's cap is given back only if that
  period is still open. If the payout is not booked yet, the workflow waits.
- **Reconciliation.** `pnpm reconcile --from <time> --to <time>`, run in
  `packages/reconciliation`, compares the ledger with the partner's statement and names each
  mismatch (markdown or JSON). It writes nothing. With `--apply` it marks matches that have a
  verified receipt as settled, with no ledger posting. It also starts reversals we missed; the
  reversal workflow books the refund.
- **Property tests** (fast-check) run random call sequences against the real ledger. After every
  step: at most one settle per claim, the journal balances and only grows, money is conserved, and
  replays and refused calls write nothing.

Run the reconciliation demo (needs only Postgres). It works in a throwaway database: two paid
claims, one with a wrong amount at the mock partner. The report names it, and `--apply` marks only
the other one as settled.
```sh
pnpm install
docker compose up -d --wait
cd packages/reconciliation && pnpm demo
```

**What is mock or not proven:**
- **The partner is a mock,** and so are its rates. There is no UI for the family to confirm a rate.
- **No server for the webhooks.** The receiver is a library that the tests wire up. Slice 2b adds a
  worker process, which `--apply` needs to book a reversal.
- **`--apply` has not been run against a deployed Temporal server.** Its tests use a local
  Temporal test server.
- **A partner must report a spent quote as used,** never as expired. "Expired" is read as proof
  that nothing was debited, and the workflow then pays again with a new quote.
- **Extra USDC debits** can be recorded in the ledger (`fx_adjustment`), but no workflow does so
  yet. The mock always debits the reserved amount.
- **The statement has a lookback** (24 hours by default). A payout that stays pending longer than
  that is seen on the statement by no run with the default lookback.

## Slice 2b: ask in plain words
A parent types "send Aarav money for books" and an amount. A language model (DeepSeek) reads the
message. It never decides, and it never touches the money: code does both
([ADR 0015](docs/adr/0015-agent-proposals-and-policy-gate.md)).

```mermaid
flowchart LR
  M[Message and typed amount] --> A[Model: what is asked, for whom, any risk, how sure]
  A --> G{Policy gate, plain code}
  M -- amount --> G
  G -- deny --> X[Nothing is paid]
  G -- needs approval --> H[Parent approves] --> P[PayoutWorkflow, once per claim]
  G -- auto --> P
```

- **The model answers four closed questions.** The amount is always the one the parent typed. A
  refusal, a timeout or an answer in the wrong shape is a denial.
- **The gate is a pure function.** A first payout, a large or repeated amount, any doubt from the
  model, or a message that does not name exactly the chosen person needs approval.
- **One request pays at most once,** also after a double submit, a double approval or a crash.

**See it:** a [recorded run](docs/recorded-run.md) with the real model. The worker is killed after
the partner has paid and the reply was lost. A new worker finishes the job: one payout.

**Measured** on 49 messages we wrote, five times each, with `deepseek-flash`
([report](packages/agent/evals/reports/deepseek-flash.md)):

| | With the model | Without it: name matching, same gate |
|---|---|---|
| Right answer, first try | 48 of 49 | 31 of 49 |
| Messages where money would wrongly leave without approval | 0 | 17 |

These are our own cases and few, so they show the design at work, not an error rate. CI replays the
recorded answers on every change.

**Try it** without a key (a canned model, local only):
```sh
docker compose up -d --wait
pnpm --filter @allowance-vault/agent drive
```
Commands and settings are in [`packages/README.md`](packages/README.md).

**Not covered:** there is no login, so a receipt cannot prove who approved. There is no screen, only
a command line. The message, first names and aliases go to DeepSeek, so use invented ones.

## Roadmap
1. **Paid exactly once** (off-chain): ledger, payout workflow, mock partner. Released as `v0.1.0`.
2. **Webhooks, FX, reversals and reconciliation** (off-chain). Released as `v0.2.0`.
   Then 2b, **payouts asked for in plain words**: built, not released yet.
3. **Real chain:** Anchor program, wallet route, indexer.
4. **Product and hosted demo** on devnet.

## Repo layout
```text
packages/ledger/            double-entry Postgres ledger, claim status history, FX terms and quotes
packages/payout-workflow/   Temporal payout and reversal workflows, webhook receiver
packages/mock-partner/      mock licensed payout partner: quotes, statements, signed webhooks, faults
packages/reconciliation/    ledger-vs-statement report, apply mode, demo
packages/agent/             plain-words requests: policy gate, model adapter, evals, worker, CLI
packages/events/            ClaimReleased contract and a fake source (the indexer replaces it in slice 3)
programs/allowance-vault/   Anchor program (template until slice 3)
app/                        web app (slice 4)
docs/                       problem, options, ADRs, invariants, threat model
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
build it.

## License
Apache-2.0 — see [LICENSE](LICENSE).

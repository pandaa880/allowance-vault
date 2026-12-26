# packages

Created slice by slice (v2+ plan §3). Slice 1 packages are built and released in `v0.1.0`: `ledger`, `mock-partner`, `payout-workflow`, `events`. Slice 2 adds `reconciliation` and extends the first three; released in `v0.2.0`.

| Package            | Slice | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ledger/`          | 1 → 2 | Postgres double-entry ledger: schema, migrations, idempotency-key table, posting functions. Claim status history; from slice 2, reversals, FX terms and quotes, and a read port for reconciliation. Integer base units (USDC 6 dp, INR paise).                                                                                                                                                                                                                                                                                                               |
| `payout-workflow/` | 1 → 2 | Temporal (TypeScript) `PayoutWorkflow(claimId)`: reserve, quote and bind the FX rate, pay the partner with a stable idempotency key, poll until it answers, settle or release; a rate outside the family's band holds the claim until re-confirmed, declined or expired (ADR 0014). `ReversalWorkflow(payoutId)` books a partner reversal. Webhook receiver: verifies the partner's signed webhooks, passes `paid` and `failed` to the payout workflow and starts reversals. `paid` makes the workflow check with the partner; it does not settle by itself. |
| `mock-partner/`    | 1 → 2 | Mock licensed partner with HMAC-signed webhooks. Strong mode (keys honoured, the assumed real behaviour, ADR 0011 addendum) and weak mode (dedupe by reference, lagging lookup; built in slice 1, frozen). Faults: debit then time out (slice 1); duplicate, out-of-order and badly signed webhooks, reversal (slice 2); FX quotes with expiry and a payout statement (slice 2).                                                                                                                                                                             |
| `reconciliation/`  | 2     | Report: compares the ledger with the partner's statement and lists mismatches (JSON and markdown). Read-only unless run with `--apply`, which marks verified matches as settled (no ledger posting) and starts missed reversals.                                                                                                                                                                                                                                                                                                                             |
| `agent/`           | 2b    | Plain-words payout requests (ADR 0015): policy gate, proposal store and service, claim list, worker and operator CLI, and two model adapters (DeepSeek live, replay).                                                                                                                                                                                                                                                                                                                                                                                        |
| `events/`          | 1 → 3 | `ClaimReleased` event source: a fake source in slice 1. From slice 3 also the reader of finalized events on chain (ADR 0018, part A), at `@allowance-vault/events/chain`. `vault-service` starts payouts from it.                                                                                                                                                                                                                                                                                                                                            |
| `client/`          | 3     | Codama-generated `@solana/kit` client for `allowance_vault` (committed, with its IDL), account addresses, named program errors and transaction landing (ADR 0017): `prepare`, `land`, `resume`.                                                                                                                                                                                                                                                                                                                                                              |
| `vault-service/`   | 3     | Starts payouts from the chain (ADR 0018, part B): the chain reader, a consumer that starts the payout workflow for approved partner-route claims, `expire_claim` for claims that ran out of time, the payout worker and the webhook receiver. Stores payee details and confirmed rates in Postgres schema `vault`.                                                                                                                                                                                                                                           |
| `sponsor/`         | 4     | Decides, on raw bytes, whether the key that pays visitors' fees may sign a transaction, and adds its signature. Also builds the starting gift for a new demo sender. It never sends (ADR 0020).                                                                                                                                                                                                                                                                                                                                                              |
| `ui/`              | 4     | Shared React components (amounts in base units, money formatting, light/dark tokens), if the app needs them.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## Running it

The agent has two processes: a worker and an operator CLI. Both read their settings from
environment variables and never from a file.

| Variable             | Needed by   | Default          |
| -------------------- | ----------- | ---------------- |
| `DATABASE_URL`       | worker, CLI |                  |
| `PARTNER_URL`        | worker      |                  |
| `TEMPORAL_ADDRESS`   | worker, CLI | `localhost:7233` |
| `TEMPORAL_NAMESPACE` | worker, CLI | `default`        |
| `DEEPSEEK_API_KEY`   | `propose`   |                  |
| `DEEPSEEK_MODEL`     | `propose`   | `deepseek-flash` |

Postgres, a Temporal dev server and the mock partner must be running. `migrate` prepares the
database (the ledger's migrations, then the agent's) and needs only `DATABASE_URL`; no other command
migrates.

```sh
pnpm --filter @allowance-vault/agent cli migrate
pnpm --filter @allowance-vault/agent worker
pnpm --filter @allowance-vault/agent cli propose --sender <id> --message <text> --amount <USDC> [--request <uuid>]
pnpm --filter @allowance-vault/agent cli claims --sender <id> [--stuck] [--format json]
pnpm --filter @allowance-vault/agent cli receipt --sender <id> --proposal <id>
pnpm --filter @allowance-vault/agent cli approve --sender <id> --proposal <id> --decision <id>
pnpm --filter @allowance-vault/agent cli reject --sender <id> --proposal <id>
pnpm --filter @allowance-vault/agent cli start --sender <id> --proposal <id>
```

The worker pays claims, and every 60 s it closes what ran out of time and retries failed starts.

`propose` asks the DeepSeek model (`deepseek-flash`, or `deepseek-v4-pro`) and prints the decision
and what happens next; it is the only command that reads the key, and each call costs money.
`--amount` is USDC with at most 6 decimals, such as `25` or `12.5`, and the route is always the
partner one. It prints a request id first: if a run dies, repeat it with `--request <id>` so it
cannot pay twice. It exits 0 when permitted or waiting for approval, and 1 when denied, refused or
permitted but not started.

`claims` exits 2 when it shows a stuck claim. `approve` cannot record who
approved: slice 2b has no login.

**Model evals** (`agent/evals/`): 49 hand-written messages with the answers expected of the model and
the gate (`cases.json`). CI replays each committed recording with no network and fails on a payout
sent without approval that a case does not allow, or on a report that no longer matches. Changing
the prompt or the request options makes a recording stale: record it again. That is a hand-run
command that calls the real model and costs money:

```sh
pnpm --filter @allowance-vault/agent evals:live [--model deepseek-v4-pro] [--max-usd 0.25] [--samples 1]
```

It needs `DEEPSEEK_API_KEY`, writes `evals/recordings/<model>.json` and `evals/reports/<model>.md`,
and reserves each call's worst case before making it: at most `--max-usd` per run (default 1) and
USD 5 over all runs, counted in `evals/.spend.json` (gitignored, so per checkout). `--samples 1` is a
quick check that writes to the gitignored `evals/quick/` only.

To see it all work without setting anything up, run the drive. It needs only the test Postgres. It
creates a database of its own, starts Temporal, the mock partner and the worker, pays claims
through the CLI and checks the result. `--hold` keeps it running and prints the settings above.

```sh
docker compose up -d --wait
pnpm --filter @allowance-vault/agent drive [--hold]
```

[`docs/recorded-run.md`](../docs/recorded-run.md) is the same flow with the real model and a killed
worker. `pnpm --filter @allowance-vault/agent record` writes it again; it needs `DEEPSEEK_API_KEY`.

A claim is listed as stuck after 30 minutes in `requested`, `reserved` or `payout_unknown`, 30
minutes past the end of an FX hold, or 15 minutes after being permitted if the ledger has never seen
it.

## Reconciliation

`pnpm reconcile --from <time> --to <time> [--chain] [--apply] [--format json]`, run in
`packages/reconciliation`. A time is unix ms, a date (UTC) or a date-time with an offset; the window
is `[from, to)`. It needs `DATABASE_URL` and `PARTNER_URL`, `--chain` also `PARTNER_ATTESTER` (the
partner's key on the route), and `--apply` a Temporal server for reversals (`TEMPORAL_ADDRESS`,
`TEMPORAL_NAMESPACE`). Without `--apply` nothing is written. It exits 1 only when an action failed:
read the `Result` line or `clean`, not the exit code, to learn whether the sides agree.

Without `--chain` it compares the ledger with the partner's statement, and settles no claim on
chain. With it the chain is the third side (ADR 0019), read from the vault service's stored events:

- The window must have ended 10 minutes ago (1 minute without `--chain`).
- What happened on chain before the end of the window must show in the ledger and at the partner.
- Claims of any age are compared, so the whole statement is fetched.
- Claims on a wallet route are only counted. Claims on another attester's route are left out.
- Findings show the claim's address, the chain's amount and its state: `open`, `released`,
  `confirmed`, `payout_failed`, `refunded`, `ended_uncaptured`, or `unknown` for a claim the chain
  does not show as ours.
- Nothing is done about a claim with a chain finding, except `refund_not_booked` beside the partner's
  own reversal line: a missed reversal, which `--apply` starts.

| Finding                    | What it means                                                 | Look at                                                                             |
| -------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `chain_behind`             | An allowance is not proven up to the window's end             | Is the service running and the allowance trusted? Its claims were not compared.     |
| `released_not_booked`      | USDC left the vault; no payout and no return in the ledger    | The claim's workflow: stopped, still waiting for the partner, or never started.     |
| `booked_not_released`      | The ledger shows a payout or holds a reserve; no USDC left    | Is the allowance tracked? Otherwise INR may have been paid without USDC.            |
| `captured_not_at_partner`  | The partner took the USDC and lists no payout                 | A payout still pending, a failed one not yet refunded, or a partner that lost it.   |
| `confirmed_not_at_partner` | The partner confirmed on chain a payout it does not list      | The partner's records.                                                              |
| `chain_amount_mismatch`    | The amounts differ                                            | All three amounts in the row.                                                       |
| `refund_not_booked`        | USDC came back; the ledger counts it spent or set aside       | Without a reversal line at the partner: why did the USDC come back?                 |
| `refund_not_on_chain`      | The ledger booked a return; the USDC did not come back        | The partner still holds it: `refund_claim`, or ordinary funding for a closed claim. |
| `reserve_after_ending`     | The claim ended with nothing taken; the reserve is still held | The claim's workflow.                                                               |
| `payout_failed_on_chain`   | The partner declared a payout failed that shows as paid       | Whether the INR arrived, before the USDC is refunded.                               |

Every one of these is for a person. The mock partner keeps its payouts in memory, so after a restart
it lists none of the earlier ones, and the report says so for each.

The other findings, about the ledger and the statement alone:

| Finding                   | What it means                                           |
| ------------------------- | ------------------------------------------------------- |
| `ready_to_settle`         | All agree. `--apply` settles it                         |
| `unverified_receipt`      | Paid on a poll answer only: no signed webhook yet       |
| `missing_in_ledger`       | The partner lists a payout for a claim the ledger lacks |
| `missing_at_partner`      | A booked payout the statement does not list             |
| `not_booked`              | A listed payout with nothing booked                     |
| `paid_but_failed`         | A listed payout for a claim the ledger holds as failed  |
| `amount_mismatch`         | The statement's amount differs from the ledger's        |
| `currency_mismatch`       | The same for the currency                               |
| `extra_payout`            | More than one payout for a claim                        |
| `reversal_not_booked`     | The partner reversed and the ledger has not booked it   |
| `refund_without_reversal` | The ledger booked a refund the statement does not show  |
| `duplicate_line`          | The statement lists a payout twice                      |
| `status_mismatch`         | The claim's status and its refund postings contradict   |

## The client

`@allowance-vault/client` turns a list of instructions into a finalized answer (ADR 0017).

1. `prepare` sets the compute limit, a capped priority fee and the blockhash, and returns the
   `blockhashSlot` it was read at. Pass no compute budget instructions of your own.
2. You sign.
3. `land({ transaction, blockhashSlot }, store, rpc, clock)` records the transaction and sends the
   same bytes until it is `landed`, `failed`, `rejected`, `expired` or `unknown`.
4. `resume(record, store, rpc, clock)` follows a stored record after a crash or an `unknown`. It
   throws `RecordClosedError`, sending nothing, if the transaction was rejected.

The store is yours to supply. Besides `save`, it closes a record as rejected or marks it resumed,
and those two must be atomic and durable. `@allowance-vault/client/testing` has an in-memory one for
tests.

- On `unknown`, do not sign a new transaction: resume with the stored record.
- An old record, or `unknown` with reason `history_too_short`, may need another node, one that still
  holds the history back to the record's `blockhashSlot`.
- Give `createClusterRpc` the URL of one node, not of a load balancer.
- That node must keep transaction history (`--enable-rpc-transaction-history`), or `expired` can be wrong.
- If `land` throws `RecordUncertainError`, land the same signed transaction again. Do not sign a new one.
- Before signing `fund` or `withdraw` again, compare the balances: the program cannot tell a repeat
  from a new request.

| Command          | Needs                            | What it does                                                                 |
| ---------------- | -------------------------------- | ---------------------------------------------------------------------------- |
| `test`           | nothing                          | Unit and property tests, and that `src/generated` matches the IDL.           |
| `generate`       | nothing                          | Regenerates `src/generated` from `idl/allowance_vault.json`.                 |
| `check:idl`      | `anchor build`                   | Fails if the committed IDL differs from the built one.                       |
| `test:validator` | `anchor build`, Solana CLI 4.3.2 | Runs the client on a throwaway local validator. Never devnet. Not in `test`. |

```sh
pnpm --filter @allowance-vault/client <command>
```

After changing the program: run `anchor build` (the normal build, not `demo`), copy
`target/idl/allowance_vault.json` to `packages/client/idl/`, run `generate` and commit both.

## The chain reader

`@allowance-vault/events/chain` reads the events of tracked allowances into its own Postgres schema,
`chain`. The design is ADR 0018, part A.

1. `migrateChain(pool)` creates the schema. The pool needs direct connections, not a
   transaction-mode pooler.
2. Build `{ rpc: createChainRpc(createSolanaRpc(url)), store: new PgEventStore(pool), config }`. The
   config holds the cluster's genesis hash, the accepted mints and `oldTransaction`, a finalized
   transaction at least 1000 slots old. An empty database needs it.
3. `track(deps, address)` starts reading one allowance.
4. `readChain({ ...deps, settings: DEFAULT_SETTINGS, clock: readerClock, report }, signal)` checks
   the node, then reads and sweeps until the signal aborts. `catchUp`, `sweep` and `checkNode` do
   one step each; call `checkNode` before the others.

- Give the URL of one node that keeps transaction history, not of a load balancer.
- An allowance is `trusted` only after a sweep found the stored events and the accounts to agree.
  `matchedAt` says when that last happened and `ageMs` how long ago, by the database's clock.
- `readChain` reports `stale` once when there was no match for `staleAfterMs` (15 minutes).
- `catchUp` handles `maxTransactions` (200) transactions after the cursor's slot per visit, and that
  slot again. `readChain` goes on without waiting. A sweep reads everything. The list of signatures
  since the cursor is held in memory whole, so both grow with a backlog.
- A new or changed program event stops the reader until the client is regenerated, the reader is
  updated and a migration adds its name.
- A slot is `numeric(20,0)`. Amounts are in `data` (the chain's bytes) and as strings in `payload`.

**What the sweep cannot notice when missing:** `RouteAdded`, the four `*Queued`
events, `ChangeCancelled`, `GuardianResigning`, `ResignationCancelled` and `RentWithdrawn`, ever.
A change to the rules, the funds or a claim is noticed until something later covers it: a newer
rules version, newer tracked funds or a later state of the claim. How a claim ended is always
noticed, also after it is closed. Code that needs a queued change or a route reads the account.

| Command          | Needs                          | What it does                                        |
| ---------------- | ------------------------------ | --------------------------------------------------- |
| `test`           | the test Postgres              | Unit, Postgres and property tests; no Solana tools. |
| `test:validator` | the above, `anchor build`, CLI | Reads a full flow on a throwaway local validator.   |

```sh
pnpm --filter @allowance-vault/events <command>
```

## The vault service

`@allowance-vault/vault-service` runs the path from an approved claim on chain to INR at the mock
partner. It starts a payout only when the stored events, the route account and the stored payee
details all agree; otherwise it waits or says that a person is needed, on stderr, once per claim and
reason. Read the doubt before acting: a `needs_person` claim is never started again by itself.

The service has a task queue of its own, `chain-payouts`: a worker without the chain must never
take a claim on chain. A reversal of such a claim is started on that queue too, by the webhook
receiver and by reconciliation.

**Not done yet:**

- Claims on a wallet route are not in the ledger. The service ignores them.
- Payee details are stored as they are and are not deleted yet.
- Nothing takes the details from the family: they are written with `PgDetailsStore.put`, by code.

| Variable                      | Needed by               | What                                                  |
| ----------------------------- | ----------------------- | ----------------------------------------------------- |
| `DATABASE_URL`                | service, migrate, track | Postgres, direct connections.                         |
| `RPC_URL`                     | service, track, partner | One node that keeps transaction history.              |
| `GENESIS_HASH`                | service, track          | Of that cluster.                                      |
| `USDC_MINT`                   | service, track, partner | The accepted mint.                                    |
| `OLD_TRANSACTION`             | service, optional       | A finalized transaction at least 1000 slots old.      |
| `TEMPORAL_ADDRESS`            | service                 | `host:port`.                                          |
| `TEMPORAL_NAMESPACE`          | service                 |                                                       |
| `PARTNER_URL`                 | service                 | The mock partner: https, or http on this machine.     |
| `PARTNER_ATTESTER`            | service                 | The partner's key on the route.                       |
| `PARTNER_SETTLEMENT`          | service, partner        | The partner's token account.                          |
| `FEE_PAYER_KEY_FILE`          | service                 | Key file that pays `expire_claim` fees, nothing else. |
| `MOCK_PARTNER_WEBHOOK_SECRET` | service, partner        | `whsec_` and base64.                                  |
| `WEBHOOK_PORT`                | service                 | The receiver listens on 127.0.0.1.                    |
| `ATTESTER_KEY_FILE`           | partner                 |                                                       |
| `PARTNER_FEE_PAYER_KEY_FILE`  | partner, optional       | Pays the partner's fees instead of the attester.      |
| `PARTNER_PORT`                | partner                 | The partner listens on 127.0.0.1.                     |
| `WEBHOOK_URL`                 | partner                 | `http://127.0.0.1:<WEBHOOK_PORT>/webhooks/partner`.   |

A key file holds 64 numbers, as the Solana CLI writes it. Settings come from environment variables
and never from a `.env` file. A missing or malformed one stops the start and is named, without its
value. Postgres, a Temporal server and a Solana node must be running.

```sh
pnpm --filter @allowance-vault/vault-service service migrate
pnpm --filter @allowance-vault/vault-service service track <allowance address>
pnpm --filter @allowance-vault/vault-service partner
pnpm --filter @allowance-vault/vault-service service
```

Only tracked allowances are read, so only they can be paid. SIGINT or SIGTERM stops both processes
after the work under way.

| Command          | Needs                                 | What it does                                                 |
| ---------------- | ------------------------------------- | ------------------------------------------------------------ |
| `test`           | the test Postgres, Temporal CLI       | Unit, Postgres and Temporal tests; no Solana tools.          |
| `test:validator` | the above, `anchor build`, Solana CLI | The whole path on a throwaway local validator. Never devnet. |

## The recorded run on devnet

`pnpm --filter @allowance-vault/vault-service devnet` writes `docs/devnet-run.md`, if every check
holds. It refuses any cluster but devnet or a validator on this machine, and takes about 20 minutes.

- On a local validator it checks everything and writes no page. Each run mints another 600 test USDC.
- The program must be deployed at its address, with `deployer.json` as its upgrade authority.
- `RPC_URL`: a node that keeps its history.
- `KEYS_DIR`: a folder outside the repo with devnet-only keys: `deployer`, `sender`, `spender`,
  `guardian`, `partner`, `relayer`, `pause-authority` and `mint`, each as `<name>.json`. The
  deployer needs about 0.5 SOL for a first run.
- Postgres (`docker compose up -d --wait`) and, as in the tests, `TEMPORAL_CLI_PATH`.

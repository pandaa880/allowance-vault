# packages

Created slice by slice (v2+ plan §3). Slice 1 packages are built and released in `v0.1.0`: `ledger`, `mock-partner`, `payout-workflow`, `events`. Slice 2 adds `reconciliation` and extends the first three; released in `v0.2.0`.

| Package            | Slice | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ledger/`          | 1 → 2 | Postgres double-entry ledger: schema, migrations, idempotency-key table, posting functions. Claim status history; from slice 2, reversals, FX terms and quotes, and a read port for reconciliation. Integer base units (USDC 6 dp, INR paise).                                                                                                                                                                                                                                                                                                               |
| `payout-workflow/` | 1 → 2 | Temporal (TypeScript) `PayoutWorkflow(claimId)`: reserve, quote and bind the FX rate, pay the partner with a stable idempotency key, poll until it answers, settle or release; a rate outside the family's band holds the claim until re-confirmed, declined or expired (ADR 0014). `ReversalWorkflow(payoutId)` books a partner reversal. Webhook receiver: verifies the partner's signed webhooks, passes `paid` and `failed` to the payout workflow and starts reversals. `paid` makes the workflow check with the partner; it does not settle by itself. |
| `mock-partner/`    | 1 → 2 | Mock licensed partner with HMAC-signed webhooks. Strong mode (keys honoured, the assumed real behaviour, ADR 0011 addendum) and weak mode (dedupe by reference, lagging lookup; built in slice 1, frozen). Faults: debit then time out (slice 1); duplicate, out-of-order and badly signed webhooks, reversal (slice 2); FX quotes with expiry and a payout statement (slice 2).                                                                                                                                                                             |
| `reconciliation/`  | 2     | Report: compares the ledger with the partner's statement and lists mismatches (JSON and markdown). Read-only unless run with `--apply`, which marks verified matches as settled (no ledger posting) and starts missed reversals.                                                                                                                                                                                                                                                                                                                             |
| `agent/`           | 2b    | Plain-words payout requests (ADR 0015): policy gate, proposal store and service, claim list, worker and operator CLI, and two model adapters (DeepSeek live, replay).                                                                                                                                                                                                                                                                                                                                                                                        |
| `events/`          | 1 → 3 | `ClaimReleased` event source: a fake source in slice 1, replaced by the finalized-event indexer in slice 3.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `client/`          | 3     | Codama-generated `@solana/kit` client for `allowance_vault` (committed, with its IDL), account addresses, named program errors and transaction landing (ADR 0017): `prepare`, `land`, `resume`. Nothing uses it yet.                                                                                                                                                                                                                                                                                                                                         |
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

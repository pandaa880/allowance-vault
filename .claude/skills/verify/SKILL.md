---
name: verify
description: Prove a change works by running the real payout flow end to end (worker process, operator CLI, Temporal, Postgres, mock partner). Use after changing the ledger, payout workflow, mock partner, agent or reconciliation packages, before calling the work done or opening a PR, or when asked to verify, smoke test or try it out.
---

# Verify a change

Tests show that the parts are right. This shows that the running system is. Everything is local and
mock: no real money, no devnet, no model API key.

## 1. Set up

From the root of the checkout or worktree that holds the change:

```sh
pnpm install --frozen-lockfile
docker compose up -d --wait
```

- "Port is already allocated" on 54329: another worktree's Postgres is running. Use that one; the
  drive makes a database of its own. Do not stop it.
- Docker not running: ask the user to start it. Without Postgres nothing here can be verified.
- Temporal: the SDK downloads a dev server on first use. If `temporal` is installed, skip the
  download with `export TEMPORAL_CLI_PATH=$(which temporal)`.

## 2. Drive the payout flow

```sh
pnpm --filter @allowance-vault/agent drive
```

About 40 seconds. It exits 0 and prints `DRIVE PASSED`, or names each failed check. It covers:

1. The partner takes the money and the reply is lost: still one payout, and the books match.
2. Approve by CLI, pay by the worker: one payout, and a second approve or start is refused.
3. One base unit over the cap: denied, nothing paid.
4. Above the automatic limit: waits for approval, even for someone paid before.

## 3. Exercise what you changed

The drive covers only those four paths. Pick the row for your change and look at the behaviour
itself:

| Changed | Also do |
| --- | --- |
| Agent service, CLI, worker | Hold the stack (below) and run the commands you touched, including one that must be refused |
| Payout workflow, mock partner faults | `pnpm --filter @allowance-vault/payout-workflow test` (includes killing the worker mid-payment) |
| Ledger, migrations | `pnpm --filter @allowance-vault/ledger test` |
| Reconciliation | `pnpm --filter @allowance-vault/reconciliation demo`: it must name the wrong amount, and `--apply` must settle only the other claim |
| Anchor program | Not covered here. It is a template until slice 3 |

To hold the stack, run this in the background and wait for `Holding.` in its output:

```sh
pnpm --filter @allowance-vault/agent drive --hold
```

It prints the `export` lines and ready-made `claims`, `receipt` and `approve` commands for a waiting
proposal. It also prints a `propose` command, which calls the real model: it needs
`DEEPSEEK_API_KEY` and costs money, so run it only if the user asks. When finished, stop it with the `kill` command it prints; it then removes its database.

If a new behaviour matters to every payout, add a check for it to
`packages/agent/test/drive/drive.ts`.

## 4. Gates

```sh
pnpm run gates
```

For Rust changes also run the two cargo commands in `AGENTS.md`.

## 5. Report

Give the result of each step, with the output that proves it: the drive's last line, and what the
commands from step 3 printed. Say what you did not check.

- A failed check is a finding. Work out whether the code or the check is wrong before changing
  either. `docs/05-invariants.md` and the ADRs decide which.
- Never loosen a check, raise a timeout or skip a step to get a pass.
- Rerunning until it passes is not a pass. Report a flaky result as flaky.

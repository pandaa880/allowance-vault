# 0022: Database logins and rules the database enforces

- **Status:** accepted
- **Date:** 2026-12-27
- Changes the deferred part of [ADR 0012](0012-ledger-model.md). The database is used by the local demo only.

## Problem

Every process logs in as the Postgres superuser. One bug could switch off every guard and read every table. Three independent reviews also showed that the database accepts postings and histories that only the application refuses.

## Decision

### Logins

| Role                       | Login                                                                                                                      | May                                                                                                                                            |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| superuser of the container | only to create the roles below                                                                                             | nothing else uses it                                                                                                                           |
| `av_migrator`              | migrations                                                                                                                 | owns the database and all schemas; not a superuser                                                                                             |
| `av_agent`                 | agent worker and command line, for proposals and policies                                                                  | read and insert in `agent`; read `ledger`                                                                                                      |
| `av_payout`                | every process that posts payouts without a chain: the agent worker's second pool, and the report when it finishes a return | read and insert in `ledger`                                                                                                                    |
| `av_service`               | vault service                                                                                                              | read and insert in `ledger`, `chain` and `vault`; update only the reader's columns of `chain.allowances`; delete only in `vault.claim_details` |
| `av_report`                | the reconciliation report itself                                                                                           | read `ledger` and `chain`                                                                                                                      |

- No role but the first is a superuser, and none has `BYPASSRLS`, `CREATEROLE`, `CREATEDB` or `REPLICATION`. Application roles own nothing, and have no `TRUNCATE`, `TRIGGER`, `REFERENCES` or DDL right. `PUBLIC` has no right on the database or its schemas.
- Only `av_service` can read payee details.
- The worker that pays claims has one pool per login, so a bug in reading a typed message cannot post to the ledger.
- A process refuses to start when its login is a superuser, can bypass row security, or owns one of our schemas. Migrations refuse a superuser too.
- The grants cover every write there is today: only `chain.allowances` is ever updated, rows are deleted only from `vault.claim_details`, every other table is insert only, and an insert that meets an existing key does nothing.
- Passwords come from the environment. The local ones are throwaway, and Postgres listens on 127.0.0.1 only.
- No row level security: no person logs in to this database, and each process needs every row of its tables.

### Rules in the ledger

1. A posting names an existing claim or none. A claim's scope and currency are those of a scope that exists. `openClaim` therefore creates a new scope in the same transaction as the claim; today a claim is opened before the first funding of its month.
2. Every entry of a claim's posting is in the claim's own scope and currency. It has the claim's amount, except in `fx_adjustment`.
3. A claim has at most one `reserve`, one of `settle` or `release`, one `refund` and one `restore`. `settle` and `release` need the `reserve`, `refund` needs the `settle`, and `restore` needs the `refund`.
4. `kind` is one of the kinds the ledger writes. Every posting has exactly one idempotency key by commit.
5. A transition follows the previous one: the next `seq`, `from_state` equal to the last `to_state`, and a (from, event, to) that `transition()` allows. A test ties the table of allowed steps to the code.
6. The sum of a claim's `fx_adjustment` postings, and a reversal together with its refund, stay checked by the application.
7. Cap totals stay in the application, under the scope lock: they are sums over many rows.

### Closed transactions and restores

The guard compares the 64-bit transaction id **and** `created_at = now()`. A trigger sets both on insert, so a caller cannot choose them. After a restore on a new server an old id can come round again; the same microsecond cannot, unless the clock is set back to it. That rest is accepted for a demo. The restored rows come from a database that enforced the rules, so the rules are not run over them again. Backups are full dumps. A data-only restore with triggers disabled is not supported, because it leaves every `ENABLE ALWAYS` guard weaker. A test dumps, restores and compares the guards.

### Locks, timeouts and commits

- Each package has an advisory lock namespace of its own, listed in one place and tested to be distinct.
- Every connection has a statement, lock and idle timeout.
- A unit of work fails unless Postgres answers `COMMIT`.

### Payee details (FR-48)

- Encrypted in the application with AES-256-GCM, a fresh nonce per row, and the claim address and biller hash as additional data, so a row cannot be moved to another claim. The key comes from the environment and is never in the database, a log or an error.
- Deleted by the service, with the salt, when the claim is over as [ADR 0020](0020-app-and-hosted-demo.md) defines it: refunded, cancelled, rejected, expired, or past the 30 days in which a confirmed payout can be reversed.

## Not done, on purpose

This is a demo. Electric is dropped, so no role needs `REPLICATION`. Online migrations, paged reads, archives and erasable agent messages stay out.

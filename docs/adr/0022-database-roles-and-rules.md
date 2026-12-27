# 0022: Database logins and rules the database enforces

- **Status:** accepted
- **Date:** 2026-12-27
- Changes the deferred part of [ADR 0012](0012-ledger-model.md). The database is used by the local demo only.

## Problem

Every process logs in as the Postgres superuser. One bug could switch off every guard and read every table. Three independent reviews also showed that the database accepts postings and histories that only the application refuses.

## Decision

### Logins

| Role                       | Login                          | May                                                                                                                                            |
| -------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| superuser of the container | only to create the roles below | nothing else uses it                                                                                                                           |
| `av_migrator`              | migrations                     | owns the database and all schemas; not a superuser                                                                                             |
| `av_agent`                 | agent worker and command line  | read and insert in `agent` and `ledger`                                                                                                        |
| `av_payout`                | payout worker                  | read and insert in `ledger`                                                                                                                    |
| `av_service`               | vault service                  | read and insert in `ledger`, `chain` and `vault`; update only the reader's columns of `chain.allowances`; delete only in `vault.claim_details` |
| `av_report`                | reconciliation report          | read `ledger` and `chain`                                                                                                                      |

- No role but the first is a superuser, and none has `BYPASSRLS`, `CREATEROLE`, `CREATEDB` or `REPLICATION`. Application roles own nothing, and have no `TRUNCATE`, `TRIGGER`, `REFERENCES` or DDL right. `PUBLIC` has no right on the database or its schemas.
- Only `av_service` can read payee details.
- A process refuses to start when its login is a superuser, can bypass row security, or owns one of our schemas. Migrations refuse a superuser too.
- Passwords come from the environment. The local ones are throwaway, and Postgres listens on 127.0.0.1 only.
- No row level security: no person logs in to this database, and each process needs every row of its tables.

### Rules in the ledger

1. A posting names an existing claim or none. A claim's scope and currency are those of a scope that exists.
2. Every entry of a claim's posting is in the claim's own scope, and has the claim's amount, except `fx_adjustment`.
3. A claim has at most one `reserve`, one of `settle` or `release`, one `refund` and one `restore`. `restore` needs the refund.
4. `kind` is one of the kinds the ledger writes. Every posting has exactly one idempotency key by commit.
5. A transition follows the previous one: the next `seq`, `from_state` equal to the last `to_state`, and a (from, event, to) that `transition()` allows. A test ties the table of allowed steps to the code.
6. Cap totals stay in the application, under the scope lock: they are sums over many rows.

### Closed transactions and restores

The guard compares the transaction id **and** `created_at = now()`. After a restore on a new server an old id can come round again; the old time cannot. Backups are full dumps. A data-only restore with triggers disabled is not supported, because it leaves every `ENABLE ALWAYS` guard weaker. A test dumps, restores and compares the guards.

### Locks, timeouts and commits

- Each package has an advisory lock namespace of its own, listed in one place and tested to be distinct.
- Every connection has a statement, lock and idle timeout.
- A unit of work fails unless Postgres answers `COMMIT`.

### Payee details (FR-48)

- Encrypted in the application with AES-256-GCM, a fresh nonce per row, and the claim address and biller hash as additional data, so a row cannot be moved to another claim. The key comes from the environment and is never in the database, a log or an error.
- Deleted by the service when the claim is over and 24 hours have passed. A later reversal does not need them: it is matched by claim and payout id.

## Not done, on purpose

This is a demo. Online migrations, paged reads, archives and erasable agent messages stay out.

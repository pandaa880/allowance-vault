# 0012 — Ledger model (double-entry, append-only, idempotency table, base units)

- **Status:** accepted
- **Date:** 2026-11-23 (accepted 2026-11-24)

> Draft written by the AI from your decisions. Your own dictated answers are in
> `../09-open-questions.md` (2026-11-24); you accepted this text on 2026-11-24. Items marked `[YOU]` or "proposed" inside stay open.

## Context

The payout workflow (ADR 0011) needs a record of what we owe, what is in flight and what has
left, that survives crashes and retries and can be checked against the partner and the chain. The
old conservation rule, `funded = held + released + refunded` (L4), depends on an undecided design
choice: if the funds sit in the sender's Squads smart account (ADR 0002, option 5, the hybrid; the D1 pick is still made in slice 3) we never
"hold" them, so "held" has no meaning. An invariant worded around where a balance sits breaks when
that choice is made. It must talk about flows between named accounts instead (OQ-04).

Further forces: a failed payout and a late reversal must be told apart because they treat the
period cap differently (OQ-05); an FX move must land somewhere visible (OQ-07); the ledger is
append-only but people may ask for their data to be deleted (OQ-17); rule changes alter the cap
over time (OQ-14).

## Options

1. **Balances per account, updated in place.** Simple reads. Cost: no audit trail, and a crash or
   a bug silently changes history.
2. **Double-entry, append-only journal in Postgres.** Every entry moves value from one account to
   another; corrections are new entries. Cost: more rows and a little more care on reads.
3. **Event sourcing with projections.** Full history and flexible views. Cost: heavier than slice 1
   needs; YAGNI.

## Decision

**Option 2**: a double-entry, append-only journal in Postgres. Integer base units only (USDC 6
decimals, INR 2 decimals, `bigint`), never floats.

**Accounts (flow-based, location-free)**

| Account         | Meaning                                                                          |
| --------------- | -------------------------------------------------------------------------------- |
| `authorized`    | Amount the sender's rules allow in a period (set by the `AllowanceFunded` event) |
| `reserved`      | Set aside for a claim, outcome not final (includes `payout_unknown`)             |
| `released`      | Paid out to a route                                                              |
| `refunded`      | Returned to the sender; its own account, not folded into unused                  |
| `fx_adjustment` | Explicit difference when a rate moves and someone carries it                     |
| `unused`        | Derived: `authorized` minus the other accounts. Not stored, computed per period  |

"Funded" is an event, `AllowanceFunded(amount)`, that references the on-chain limit. It is not a
balance. Under the lean in ADR 0002 (sender-owned Squads smart account with limits) we never hold
funds: the ledger records reservations against a limit, not balances. If a vault PDA is chosen in
slice 3, it is used with devnet test tokens only, and the same accounts still apply.

**Conservation (replaces L4)**
(The wording below is superseded by the 2026-12-09 addendum: its "Per claim" paragraph, the `restored` term in
the period equation (written out in L4 as `− restored`), and the `fx_adjustment` exception to `unused >= 0`.)

- **Per claim:** each claim's reserved amount ends in exactly one of `released` or `refunded`
  (plus an `fx_adjustment` entry when a move is carried).
- **Per period:** `authorized = unused + reserved + released + refunded + fx_adjustment`. Because
  `unused` is the residual, this identity alone can never fail, so the tests assert what can: every
  journal transaction balances (L2), and `unused >= 0` for requests (the period is never over-committed; a post-start `fx_adjustment` is the one exception, addendum 2026-12-09). The cap
  available to claim is `unused` plus refunds that are allowed to restore it (failed at once,
  reversed once settled), landing in the current period. **How a refund counts (default accepted
  2026-11-24):** a failed payout returns its reserve to `unused` at once; a reversal after paid posts
  `released → refunded` when the refund settles, and then a restoring entry returns that amount to
  `unused` in the current period. The cumulative `refunded` flow stays on the books for the audit
  trail; only the restore entry gives cap back.
- The core enforces both, whatever the FX policy decides, because any carried difference must be
  an explicit entry.

**Claim states (partner route).** `requested → reserved → payout_unknown? → paid → settled`, with
`failed` and `reversed` also possible. Final states: `failed`, `settled`, `reversed`. `paid` is not
final; `settled` stays final (a later return is a post-settlement adjustment, below).

**Mapping to FR-12 and ADR 0006 (decided).** Two separate steps: `PartnerConfirmed` means the
partner's signed receipt has arrived; `settled` means statement reconciliation has confirmed it
(slice 2; the slice 1 mock uses a short fixed window). The user sees "partner confirmed" at the
receipt; the ledger waits for the statement before calling it final.

| FR-12 state (on-chain, user-facing) | Off-chain sub-states                                                              |
| ----------------------------------- | --------------------------------------------------------------------------------- |
| `Requested`, `Approved`             | none: the payout has not started                                                  |
| `Released`                          | `reserved`, `payout_unknown`, `paid` (until the signed receipt arrives)           |
| `PartnerConfirmed`                  | `paid` plus signed receipt; becomes `settled` after reconciliation                |
| `PayoutFailed`                      | `failed`                                                                          |
| after `PartnerConfirmed`            | `reversed` and post-settlement adjustments, shown as events, not new FR-12 states |

**Post-settlement adjustments (decided 2026-11-23).** A return after `settled` is a new linked
`post_settlement_adjustment` record; `settled` stays final. Reason codes: `bank_return`,
`partner_recall`, `legal_hold` (a named placeholder, not built), `other`, with an opaque reference.
It is posted automatically only from a partner's signed event or statement line; otherwise it is
manual, needs approval, and leaves an audit entry.

**Balanced in the database (FR-32).** A deferred constraint trigger checks that the entries of a
journal transaction sum to zero per currency at commit.

**Append-only.** No `UPDATE` or `DELETE` on entries; the application role has no such grant.
Corrections are reversing entries. A claim's current state is derived from its entries, or kept in
a status table that is itself written only through a transition function.

**Idempotency table.** One row per `(scope, key)` with `request_hash`, `response`, `created_at` and
an optional expiry. Replaying a key with a different request hash is rejected (L3). A unique key on
the claim row (the natural key of ADR 0011, open intents only) is the second guard.

**Data model**

```mermaid
erDiagram
  ACCOUNT ||--o{ ENTRY : "debited or credited by"
  JOURNAL_TX ||--|{ ENTRY : contains
  INTENT ||--o| CLAIM : becomes
  CLAIM ||--o{ JOURNAL_TX : "moves value through"
  INTENT_KEY }o--|| INTENT : identifies
  RULE_VERSION ||--o{ CLAIM : "active when quoted"
  QUOTE_POLICY_SNAPSHOT ||--o{ CLAIM : "bound to"
  ACCOUNT { text id PK }
  ENTRY { bigint amount_base_units text currency }
  JOURNAL_TX { uuid id PK text kind }
  CLAIM { uuid claim_id PK text state }
  INTENT { uuid intent_id PK }
```

Each claim records the rule version that was active and the FX policy snapshot (id, version,
config) bound when the quote was made, so rules that change later never rewrite history.

**Privacy (OQ-17).** The ledger and chain hold only opaque ids, amounts and states. No names,
phone numbers, bank references, free-text memos or hashes of personal data. Personal data sits in
a separate erasable store keyed by an opaque person id; the partner holds the bank reference and we
keep a partner-side token. Deleting a person erases the mutable row (pseudonymization); ledger
entries stay. Retention (project default set 2026-11-24, **not legal advice**; a CA or lawyer must confirm
before any real deployment):

| Record                                                                 | Kept                                                                  | Why                                                                                                                             |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Ledger entries, receipts, partner events (opaque ids, amounts, states) | 8 years after the claim's final state                                 | Secondary sources cite 8 years under the Companies Act and 5 to 10 under bank and RBI rules; we take the longest commonly cited |
| Personal-data store (name, phone, partner token)                       | Erased on request; otherwise removed 12 months after the vault closes | Keep only while the purpose lasts; statutory records stay in the ledger under opaque ids                                        |
| Application logs                                                       | 90 days                                                               | Logs carry no personal data (tested) and are not records of account                                                             |

Where a legal retention period applies to a record, it overrides an erasure request for that record,
which is why the ledger holds only opaque ids and erasure targets the personal-data store. A test
asserts that no ledger row, receipt or log line contains a name, phone or bank reference.

**Rule changes.** The rule is in ADR 0007 (update 2026-11-23) and FR-4: tightening instant,
loosening after one day. The ledger only records which rule version was active for each claim.

## Consequences

- **Easier:** the rule holds whether funds sit with the sender or in a vault; every unit is in one
  state, so tests can assert it with fast-check (L2, L4) after every step of a random fault
  sequence; an unknown outcome has an honest place (`reserved` / `payout_unknown`).
- **Harder:** reads need a derived state or a projection; corrections need new entries; per-claim
  and per-period checks both have to be written and kept in step.
- **Rules out:** in-place balance updates, floats, and personal data in any permanent record.
- **Open:** how the ledger references the on-chain limit before
  slice 3; sender exposure on slow rails.

## What would change this

- Choosing a vault PDA in slice 3, which changes where `authorized` is verified but not the
  accounts.
- A partner that reports only net balances, so per-claim reconciliation (L6) is impossible.
- A legal requirement to erase ledger rows, not only the personal data behind them.

## Addendum 2026-11-24: Postgres client

The TypeScript packages use `pg` (node-postgres) with hand-written SQL migrations. Reasons: the ledger invariants (append-only, balanced entries, idempotency-key uniqueness) live in the database as SQL, and a raw-SQL client keeps `FOR UPDATE`, `ON CONFLICT` and SQLSTATE `23505` handling visible and testable. Alternatives considered: `postgres` (porsager), Kysely, Drizzle. `int8` columns are parsed to `BigInt` in one place, so base units never pass through a float.

## Addendum 2026-11-24: as built in PR 1, and what is deferred

- **Idempotency table:** a global `key` primary key with `request_hash` and `txn_id`. No `(scope, key)` pair, no stored response and no expiry yet; those belong to the partner request keys in slice 2.
- **One posting path:** every posting takes the touched scopes locks in sorted order, claims the key, writes, then re-derives `unused` per scope and rolls back with `OverCommitted` if one went negative. This holds for generic postings too, so lowering `authorized` below what is reserved is refused.
- **Isolation:** each unit of work starts `READ COMMITTED` explicitly. Under REPEATABLE READ the snapshot is taken before the lock wait and two reserves could both pass the cap check (test 6e runs with that as the server default).
- **Database guards:** deferred balance check per currency with a two-entry minimum, closed transactions reject later entries, every table (accounts included) blocks UPDATE, DELETE and TRUNCATE, and `accounts.id` must equal `scope/kind`.
- **Deferred (slice 1 risk accepted):** the application connects as a superuser and table owner, so it could disable triggers (`session_replication_role`) or alter tables. The text "the application role has no such grant" is not yet true. Before any hosted deploy: migrate as the owner, run the app as a non-owner role with only SELECT and INSERT. Tracked in the private BACKLOG.

## Addendum 2026-11-25: changes after the database and TypeScript audits

Two independent audits (a Postgres expert review and a TypeScript-guidelines review) changed the schema before PR 1 merged, so `0001_init.sql` was edited in place.

- **`ledger` schema, pinned search_path.** Every table is `ledger.<name>`; every PL/pgSQL function sets `search_path = pg_catalog, pg_temp` and names its tables with the schema. Before, a session could shadow `transactions` with a temporary table and slip entries into a closed transaction (replayed on a weakened copy of the function: the attack worked; with the pin it is blocked). `REVOKE TEMPORARY ... FROM PUBLIC` is part of the migration.
- **Currency belongs to the scope.** A new `scopes(scope, currency)` table, and `accounts` has a composite foreign key to it, so one scope can never mix USDC micro-units with paise even if a script skips the application check. This goes beyond the data model drawn above; the app-side check stays so callers get `CurrencyMismatch` instead of a foreign-key error.
- **Account id stays a text `scope/kind` on purpose** (not a bigint surrogate): simpler and readable in audits, at about 52 bytes per entry. Changing it later means rewriting the append-only tables, so this is a deliberate choice. Scopes may not contain "/", so the id is unambiguous.
- **Closed-transaction guard uses the database transaction id (`xid8`)**, not `now()`: timestamps can repeat within a microsecond or step backwards, ids cannot.
- **Balance check once per transaction, not per entry.** The per-entry trigger cost quadratic time and was redundant: the new-transaction trigger checks all entries at commit, and the closed-transaction guard stops entries being added afterwards.
- **Guards survive replica mode.** The append-only and closed-transaction triggers are `ENABLE ALWAYS`, so `session_replication_role = replica` does not switch them off. Every table, `scopes` included, blocks UPDATE, DELETE and TRUNCATE.
- **Timeouts and retry.** Each unit of work sets `lock_timeout` (5s), `statement_timeout` (15s) and `idle_in_transaction_session_timeout` (30s) locally, and retries up to 3 times on deadlock, serialization failure or lock timeout (safe: the idempotency key makes a repeat a replay). A lock timeout surfaces as `LockTimeout`.
- **Lock order is by lock key, not scope name**, taken in one fixed order, because two scope names can hash to the same 64-bit key. The migration lock uses the two-int advisory form, a separate keyspace, and must run over a direct (non-pooled) connection.
- **Validation at the edge.** Every posting request is parsed with zod before it reaches the journal (and copied, so later changes by the caller do not matter); rows read back are parsed too. The SQL CHECK lists and the TypeScript value lists are tied together by a test.
- **Still deferred:** database roles (the app runs as a superuser: add `ledger_owner` and a non-owner `ledger_app` with SELECT and INSERT only), `Result` unions for expected failures and branded types for ids and amounts (a follow-up PR before `payout-workflow` depends on the API), a CI job with a Postgres service, and enforcing "no inline SQL" in lint.

## Addendum 2026-11-30: claim lifecycle as a transition table

The claim states above are enforced by one pure function, `transition(status, event)` in `packages/payout-workflow/src/domain/claim-lifecycle.ts`, built from two plain tables: the events that move each state, and the events each state has already absorbed. It returns `Result<{ status, changed }, TransitionRejection>`, the same shape the ledger uses.

- **No state-machine library in the backend.** XState was considered and kept for the slice 4 frontend only. Temporal already runs the process (timers, retries, history); the backend only needs "is this event allowed here", which a table answers and a test can enumerate. The full status × event matrix (56 cells: `paid` and `failed` each split in two) is written out in the test as the spec.
- **Slice 1 states only:** `reversed` and post-settlement adjustments arrive in slice 2 with their own rows.
- **Repeats are values, conflicts are refusals.** Partner events are at-least-once and unordered, so a repeated or stale event returns `ok` with `changed: false`, and the caller posts nothing (L3). An event that contradicts the state returns `IllegalTransition { from, event }`. The two that matter most: `partner_paid` after `failed` (money may have moved after the reserve was released) and `partner_paid` from `requested` (money moved without a reserve). Both stop the workflow and alert.
- **Partner confirmed is a flag, not a state.** `paid` carries `receiptVerified`: true from a signed webhook, false from an unsigned poll answer. A later signed webhook upgrades it; a later poll never downgrades it. `reconciled` settles only a verified `paid`, otherwise `ReceiptNotVerified`.
- **`failed` records its path.** `failed` carries `reason`: `reserve_refused` (nothing was ever sent) or `partner_failed` (reserved, then the partner failed it). Each path absorbs only its own events. A partner event or a `reserved` after a refused reserve is an `IllegalTransition`, because it means a payout exists that we never reserved. Found in review: one shared no-op list for `failed` had hidden that case.
- **Persistence comes with `PayoutWorkflow`:** the claim status table is written only through this function.

```mermaid
stateDiagram-v2
  [*] --> requested
  requested --> reserved: reserved
  requested --> failed: reserve_refused
  reserved --> payout_unknown: submit_unknown
  reserved --> paid: partner_paid
  reserved --> failed: partner_failed
  payout_unknown --> paid: partner_paid
  payout_unknown --> failed: partner_failed
  paid --> paid: partner_paid (receipt now verified)
  paid --> settled: reconciled (verified receipt only)
  settled --> [*]
  failed --> [*]
```

## Addendum 2026-12-01: claim records and the L1 guard (plan 04a)

- **Two append-only tables** (`0002_claims.sql`): `claims` (one row per claim: scope, currency, amount; the primary key is the second de-duplication guard after the workflow id) and `claim_transitions` (`claim_id, seq, from_state, event, to_state`, plus `receipt_verified` for `paid` and `failure_reason` for `failed`). Current status = the highest `seq`; no rows = `requested`. Same append-only triggers as 0001; CHECK lists tied to the TypeScript lists by the schema-agreement test.
- **Status is written only through `transition()`.** `Ledger.applyClaimEvent` takes a per-claim advisory lock (a two-int keyspace of its own, so no scope name can share its key), reads the latest row, applies `transition()`, and stores a row only when the status changed. The lifecycle module moved from `payout-workflow` into the ledger domain so this is one database transaction; `payout-workflow` re-exports it. SQL backstops: the detail CHECK, `failure_reason = event`, and the `(claim_id, seq)` key; the full transition table is not repeated in SQL.
- **L1 in the ledger, not only in the workflow.** Every posting with a claim id that touches `reserved` takes the claim lock (order: scopes, then claim) and needs the opened claim (`UnknownClaim` otherwise). It must move exactly the claim's amount, in its currency and scope (`ClaimMismatch`), and the claim's **cumulative** totals must stay within bounds: ever set aside ≤ amount (`ClaimOverReserved`), ever left ≤ ever set aside (`ClaimNotReserved`). So one reserve and one exit per claim: a second settle, a release after a settle, a settle without a reserve, a second reserve, and reserve → settle → reserve → settle are all refused and rolled back. Checking the net balance alone was not enough (it resets after an exit; found in review).
- **Settle key per partner payout.** `settle:<claimId>:<payoutId>`, not `settle:<claimId>`: with one key per claim, a second partner payout would replay silently; with a key per payout, it hits the guard and surfaces. Release stays `release:<claimId>`.
- **Settle and release postings.** Settle: `reserved → released` (`unused` unchanged). Release: `reserved → source` (`unused` back up, the cap is restored).

## Addendum 2026-12-09: reversals and the restore entry (slice 2)

Decided 2026-12-09. This answers OQ-05 (does a refund restore the cap) and the
`reversed` row left open in the 2026-11-30 addendum.

**Reversals run in their own workflow.** Two triggers start the same `ReversalWorkflow`: the
partner's signed `payout.reversed` webhook and the reconciliation job when a statement line shows a
reversal. Workflow id `reversal-<partnerPayoutId>`; a duplicate start is rejected. Temporal only
de-duplicates while the id is in its retention window, so the ledger keys below stay the real guard. `PayoutWorkflow` stays short and ends at `paid` or
`settled`; it never waits days for a reversal (OQ-06).

| Claim state when the reversal arrives                                 | What the `ReversalWorkflow` does                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paid`                                                                | Transition the claim to `reversed`, post `released → refunded`, then post the restore entry.                                                                                                                                                                                                                                  |
| `settled`                                                             | Write a linked `post_settlement_adjustment` (existing reason codes, e.g. `bank_return` or `partner_recall`), then the same refund and restore postings. The claim stays `settled`.                                                                                                                                            |
| `reserved`, `payout_unknown` (not yet booked as `paid`)               | The transition is refused. The workflow keeps retrying with exponential backoff (capped at 1 hour by default) and, once the window (default: the not-found window) has passed, raises one reconciliation alert and carries on. The partner got a 2xx and will not resend, so giving up loses the refund (decided 2026-12-22). |
| `failed`, `reversed` (terminal, no payout booked or already reversed) | No retry. `reversed` is a no-op; `failed` raises a reconciliation mismatch alert (the partner reversed a payout we never booked) and stops.                                                                                                                                                                                   |

```mermaid
stateDiagram-v2
  [*] --> paid
  paid --> reversed: payout.reversed (refund, then restore)
  paid --> settled: reconciled
  settled --> settled: payout.reversed (adjustment record, refund, then restore)
  reversed --> [*]
  settled --> [*]
```

**When a refund counts as settled.** The refund settles on the signed `payout.reversed` event or on
the matching statement line, whichever arrives first. **One Postgres transaction** writes the claim
transition (or the `post_settlement_adjustment` record), `released → refunded` and the restore
entry, under the idempotency key `refund:<claimId>:<partnerPayoutId>` (same pattern as
`settle:<claimId>:<payoutId>`). The second trigger replays the key and changes nothing; there is no
state where the refund is booked but the transition or restore is not.
This keeps the rule from 2026-11-24 ("restore the cap only after the refund settles in the ledger")
and says what "settles" means.

**The restore entry gets its own account kind.** New kind `restored`.

- Problem: `summarize` in `packages/ledger/src/domain/journal.ts` reads `refunded` as debit-normal.
  A credit to `refunded` would lower the cumulative refund figure and erase the audit trail.
- Fix: the restore posts to `restored` (it adds back to `unused`). `refunded` only ever goes up.
  The counter-account and the posting's debit/credit sides are fixed in plan 05b with its tests.
- New residual, per period and scope:
  `unused = authorized − reserved − released − refunded − fx_adjustment + restored`.
- **Restore only within the same period** (decided 2026-12-09, narrows the 2026-11-24 rule). If
  the reversal settles in the claim's own period, the restore gives that period's cap back. If that
  period has closed, `refunded` is still booked for the audit trail, the money is already back with
  the sender, and no cap is restored; the next period is not inflated. Reason: a period cap mirrors
  a spending limit that resets per period (on chain from slice 3) and knows nothing about refunds,
  so a later period cannot really allow more than `authorized`. This keeps `unused <= authorized` true in every period
  (the lower bound is covered by the `fx_adjustment` rule below). The conservation line in this ADR and L4 are read with
  `+ restored` from this addendum on.
- A failed payout still returns its reserve to `unused` at once (`reserved → source`); that path
  does not touch `refunded` or `restored`.

**Per claim.** `reserved` ends in exactly one of `released` or "returned at once" (failed). A reversal
adds a second leg after `released`: `released → refunded`, and the cap comes back through `restored`.
Both postings move the claim's full amount in USDC base units. A partial reversal is out of scope
for slice 2 (the mock reverses in full).

**Consequences**

- **Property to test:** `refunded` is monotonic: after any sequence of postings, in any order,
  `refunded` per scope never decreases. Added next to L2 and L4 in the fast-check suite.
- **Also test:** a duplicate `payout.reversed`, and the webhook followed by the statement line (or the
  reverse), post once; a reversal before `paid` is refused and later succeeds; requests (reserve,
  generic postings) keep `unused >= 0`, and a restore never pushes `unused` above `authorized` (a reversal that
  settles after its period closed restores nothing); a reversal for a `failed` claim alerts and stops.
- **`fx_adjustment` is a recorded fact, not a request.** `OverCommitted` guards requests (reserve,
  generic postings). A post-start `fx_adjustment` (the partner debited more USDC than reserved,
  ADR 0014) records what already happened, so it is exempt: it may push `unused` below zero. While
  `unused < 0`, every new reserve in that period is refused. The deficit does not carry into the
  next period (same reason as the restore rule). So the bound is: requests keep `0 <= unused`;
  only an `fx_adjustment` can break it, and the report shows it.
- **Easier:** the audit view shows each refund and each cap restore as separate entries.
- **Harder:** one more account kind, one more migration (CHECK lists and the TypeScript list are tied
  by test), and a second workflow type to run and monitor.
- **Backlog, not slice 2:** `continueAsNew` for `PayoutWorkflow` and the Temporal server-restart test.

## Addendum 2026-12-22: acting on the reconciliation report

`pnpm reconcile` in `packages/reconciliation` changes nothing unless run with `--apply`. With it,
a run records `reconciled` for a claim whose only finding is `ready_to_settle`, and starts
`reversal-<payoutId>` for a claim whose only findings are `reversal_not_booked` and `not_booked`.
It posts no money itself: the reversal workflow books the refund, so a worker must be running.
An unverified receipt and a payout we never booked are only reported.

- **Lookback findings are reported** when nothing has resolved them (`not_booked`,
  `paid_but_failed`, `duplicate_line`, `status_mismatch`, `extra_payout`, `reversal_not_booked`),
  even if no line or booking of that claim falls in the window. This differs from the 05g-1 brief.
  Such a claim is reported with all its problems, so a mismatch still blocks an action on it.
- A reversal line alone counts as proof of payment for `paid_but_failed`.

## Addendum 2026-12-22: FX terms and quotes per claim

`0004_fx_terms.sql` adds three append-only tables for ADR 0014: `claim_fx_terms` (policy snapshot,
once per claim), `claim_confirmed_rates` (the first with the terms, one per re-confirm; the highest
`seq` is the band anchor) and `claim_quotes` (a quote id is unique across claims). Writes take the
claim lock of `applyClaimEvent`. An exact repeat is `replayed`; another value under the same
identity is refused. A re-confirm needs `fx_hold`, a quote needs `reserved` or `payout_unknown`
plus recorded terms. The two status rules live in the use case only: the status is the latest
transition row, which a CHECK cannot read. No money moves and no journal entry is written.

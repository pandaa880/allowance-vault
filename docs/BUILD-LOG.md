# Build log

One short entry per session or PR: the goal, what AI did, what was decided, and what was changed by
hand. Details live in the ADRs and plans. Newest first.

## 2026-12-07 — Slice 1 write-up (v0.1.0)
- **Goal:** say in the README what "paid exactly once" proves and what it does not (OQ-12).
- **AI:** Claude Code listed the failures the tests inject and the ones they don't, found that L1
  claimed more than slice 1 proves (a faulty partner can still pay twice; the ledger refuses the
  second settle), and wrote the README section, diagram and reworded L1.
- **Decided (user):** accepted the proposed boundary wording and the L1 rewording; the partner's
  behaviour is a fixed assumption, so its own faults are out of scope and FR-23 is trimmed (ADR
  0011 addendum); a server-restart test is optional (backlog).
- **By hand:** `[YOU: what you reviewed or changed]`

## 2026-12-01 — Payout workflow and fake event source (PR 04b)
- **Goal:** close slice 1: `PayoutWorkflow(claimId)` pays exactly once through timeouts after a
  debit, a lagging partner, a forgotten reference and a stopped worker (FR-20, FR-22).
- **AI:** Claude Code wrote the workflow, activities, `packages/events` and the integration tests
  (real Temporal dev server and Postgres) from plan 04. Reviews: agy Gemini Hydrogen (6 major:
  pay-again paths, unchecked reference, re-run after history loss, no pay-call budget) and
  DeepSeek v4 pro via OpenCode Go (claim bounds at the starter); Claude Code fixed them.
- **Asked (user):** run both reviews, fix the ledger flake and the kill-worker test. Claude Code
  chose a real SIGKILL of a child worker process and a separate ledger PR (#13).
- **Decided (user):** plan 04's eight answers (two PRs, poll only, unverified `paid` ends slice 1,
  `@temporalio/testing` install, four exactly-once tests, minimal stuck warning).
- **By hand:** `[YOU: what you reviewed or changed]`

## 2026-11-30 — Claim lifecycle (PR 3)
- **Goal:** one pure function decides which partner and ledger events may move a claim, before
  `PayoutWorkflow` persists anything.
- **AI:** Claude Code asked the design questions, wrote the plan, the 56-cell status × event matrix
  test and the code; DeepSeek v4 pro (via OpenCode Go) reviewed it read-only and found one major
  issue (`failed` treated two different histories as one), fixed by Claude Code.
- **Decided (user):** slice-1 states only; "partner confirmed" is a `receiptVerified` flag on
  `paid`; repeats are no-ops and contradictions are refusals; pure domain code, no table yet;
  Claude implements, DeepSeek reviews.
- **By hand:** `[YOU: what you reviewed or changed]`

## 2026-11-29 — Signed partner webhooks (PR 2b)
- **Goal:** the mock partner signs `payout.paid` / `payout.failed` webhooks (FR-21) and ships a
  `verifyWebhook` helper for the receiver.
- **AI:** Claude Code wrote the plan and the test cases as text, reviewed the code against them and
  ran the gates; DeepSeek v4.1 flash (via OpenCode Go) wrote the code and tests; one fix round
  (background delivery, an event port instead of an import across layers, smaller modules), then
  Claude Code fixed the last lint error and comments.
- **Decided (user):** receipts move to slice 3; Standard Webhooks package instead of a hand-written
  HMAC; helper only, receiver later; fault knobs wait for slice 2; Claude writes the test cases,
  a cheaper model implements.
- **By hand:** `[YOU: what you reviewed or changed]`

## 2026-11-29 — Mock partner core (PR 2)
- **Goal:** a mock payout partner that can debit and then time out (FR-21), with strong and weak
  idempotency modes, before the payout workflow is built.
- **AI:** Claude Code wrote the brief and checked the result; agy (Gemini 4 Hydrogen) wrote the
  code and tests; a second agy Hydrogen run reviewed it independently; one fix round applied.
- **Decided (user):** two PRs (signed webhooks and receipts split out to PR 2b, not delegated);
  Hono; in-memory store; typed client in the package; both timeout forms (drop, hang).
- **By hand:** `[YOU: what you reviewed or changed]`

## 2026-11-26 — LiteSVM fix (PR 3) and ledger `Result` unions (PR 4)
- **Goal:** make the template LiteSVM test load SBPF v3 builds; return expected ledger refusals
  as values before the payout workflow uses the ledger.
- **AI (Claude Code):** traced `InvalidAccountData` to litesvm 0.10 vs SBPF v3 and bumped the test
  stack; redid PR 1b (the first local commit was lost with its worktree) with unit tests on a
  fake repository.
- **Decided (user):** redo 1b, split into two PRs, approve the litesvm 0.18.1 bump.
- **By hand:** `[YOU: what you reviewed or changed]`
- **Learned:** `[YOU: in your own words]`

## 2026-11-24 to 26 — Ledger package (PR 1, merged)
- **Goal:** build `packages/ledger`, the double-entry ledger behind slice 1.
- **AI (Claude Code):** set up the workspace and repo; wrote the ledger, its SQL schema and 188
  tests; ran independent reviews (Opus reviewers, a Postgres audit, DeepSeek via `pi`) and fixed
  their findings.
- **Decided (user):** `pg` with plain SQL migrations, and the schema hardening from the audits
  (ADR 0012 addenda); Node 24 with exact dependency versions (ADR 0013).
- **By hand:** `[YOU: what you reviewed or changed]`
- **Learned:** `[YOU: in your own words]`

## 2026-11-23 to 24 — Open questions answered, ADRs 0011 and 0012
- **Goal:** answer the blocking open questions before the payout and ledger ADRs.
- **AI (Claude Code):** explained how real payout partners behave (general knowledge, no partner docs
  checked); drafted ADRs 0011 and 0012; aligned requirements, invariants and ADRs 0007 and 0010.
- **Decided (user):** answers to OQ-01 to 05, 07, 14, 17 and 20 (in `09-open-questions.md`); a mock
  partner with strong and weak modes; ADRs 0011 and 0012 accepted.
- **Note:** the retention defaults (ledger 8 years) are not legal advice; a CA must confirm them.
- **By hand:** `[YOU: what you reviewed or changed]`

## 2026-11-20 — Architecture review of the v2+ design, requirements, open questions
- **Goal:** a written starting point: requirements, review findings and gaps to close.
- **AI (Claude Code):** wrote review findings R12–R21, `08-requirements.md` and
  `09-open-questions.md` (33 questions); checked one competitor (heirvault.xyz).
- **By hand:** `[YOU: which questions you answered and what you decided]`
- **Learned:** `[YOU: in your own words]`

## 2026-11-20 — Align project files with the v2+ plan
- **Goal:** make every note, README and ADR agree with the plan (four slices, two routes).
- **AI (Claude Code):** updated ADRs 0002, 0006, 0009, 0010, the READMEs, AGENTS.md, docs 02–05 and
  the architecture page. No code written.
- **Decided (user):** build deep in four slices (2026-11-17); two payout routes, FX and reversals,
  hosted devnet demo (2026-11-20).
- **By hand:** `[YOU: what you reviewed or changed]`

## 2026-11-13 — Squads Smart Account policy spike (code read)
- **Goal:** can allowance rules run inside a Squads Smart Account instead of our own vault?
- **AI (Claude Code):** read the Squads policy code (nothing built or run); wrote the spike note and
  added option 5 (hybrid) to ADR 0002.
- **Found:** no custom policy programs; hooks are the extension point, and our hook must bind its
  state to the smart account.
- **By hand:** `[YOU]`
- **Learned:** `[YOU: in your own words]`

## 2026-11-11 — Architecture and sequence diagram v1
- **Goal:** see the whole product before deciding D1–D6.
- **AI (Claude Code):** drew the architecture and sequence diagrams in `docs/04-accounts.md`;
  drafted ADRs 0001–0010 as proposed.
- **Decided (user):** India stays primary; a US elder money guardian is a second demo scenario.
- **By hand:** `[YOU: what you reviewed or changed]`
- **Learned:** `[YOU: in your own words]`

## 2026-10-31 — Repo skeleton
- **Goal:** set up the workspace and design-doc structure before any design decisions.
- **AI (Claude Code):** ran `anchor init`; wrote AGENTS.md, the README, tooling config and draft
  design docs from earlier research.
- **By hand:** `[YOU: what you reviewed or changed]`

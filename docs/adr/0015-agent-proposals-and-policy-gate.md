# 0015 — Agent proposals and the policy gate

- **Status:** proposed
- **Date:** 2026-12-23

> Draft written by the AI from your decisions of 2026-12-23. It becomes accepted when you accept
> this text.

## Context
A parent asks in words to send money to a family member. A language model reads the message. It can
be wrong, and the message can carry instructions aimed at it, so its answer cannot be trusted with
money. Payouts must still run once and obey the same caps (L1, L4).

## Options
- **The model calls a payout tool.** Least code. A wrong or manipulated answer moves money.
- **The model proposes, code decides (chosen).** The model answers small closed questions; a pure
  function decides; the existing workflow pays. More code and more approvals to click.
- **No model, a form only.** Safe and simple; no natural-language request at all. Kept as the
  baseline the evals compare against.

## Decision
The model returns a typed answer and never an amount, an address or a transaction. Code decides
`auto`, `needs_approval` or `deny`, and only code starts a payout.

**The model may say:**
- intent: `payout_request | change_limit | question | other`
- recipient: an id from the family list, or `none`
- route: `WALLET | PARTNER`
- risk: `none | duplicate | unusual_amount | unusual_recipient | other`
- confidence: `low | medium | high`

The answer is validated against a strict schema. A refusal, a cut-off answer, a timeout or an
invalid answer is a failure, and a failure is a `deny`. An invalid answer is asked for once more.

**The amount** is typed by the parent in its own field, in USDC base units, and confirmed by them.
The model may see it, to flag a conflict with the message; nothing it returns can change it.

**The gate** is a pure function of the answer, the request, facts read from our own records and a
versioned policy:
- `deny`: not a payout request, unknown recipient, route not available, over the period's unused
  cap, or a model failure.
- `needs_approval`: over the automatic limit, any risk other than `none`, confidence below `high`,
  first payout to this recipient, or the same recipient and amount within the duplicate window.
  The last one is checked by code, whatever the model says.
- `auto`: everything else.

`WALLET` is denied until slice 3, because nothing can pay it yet. It is never turned into a
partner payout.

**Order of writes.** Facts are read and the decision is stored under one lock per recipient, so two
requests cannot both look like the first. The decision is stored before the payout starts. The
claim id is fixed when the proposal is created. If the process dies in between, a resume step
starts the stored claim again; a second start changes nothing.

**Approval** binds to the recipient, amount, route and policy hash. It runs the gate again on fresh
facts. It can turn `needs_approval` into a payout, never a `deny`. It expires after 24 hours.

**The cap** in the gate is an early answer only. The ledger reserve stays the authority.

## Consequences
- A manipulated message can at most produce a proposal for a listed family member, for the amount
  the parent typed.
- Every proposal leaves a receipt: the answer, the facts, the verdict, the reasons, the policy hash
  and the model id.
- The model can still pick the wrong family member. Approval limits and the first-payout rule
  reduce this; they do not remove it.
- The message and the first names go to the model provider. The demo family is invented.
- Slice 2b has no login: the API and command line are for local use only.
- The gate uses the model's own confidence at first. The evals compare it with agreement over
  repeated samples before that is relied on.

## What would change this
- The evals show wrong recipients reaching `auto`: remove `auto` or tighten it.
- Self-reported confidence does not track accuracy: replace or drop that rule.
- A hosted version: needs login, rate limits and a spend limit first.

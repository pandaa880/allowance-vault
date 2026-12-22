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
- risk: `none | duplicate | unusual_amount | unusual_recipient | other`
- confidence: `low | medium | high`

**The route** (`WALLET | PARTNER`) is picked by the parent in the request, not by the model.

The answer is validated against a strict schema that rejects extra fields. A refusal, a cut-off
answer or a timeout is a failure and is not retried. A complete but invalid answer is asked for once
more, and the second answer replaces the first. A failure is a `deny`.

**The amount** is typed by the parent in its own field and confirmed by them: a positive whole number
of USDC base units. Anything else is rejected before the model is called. The model may see it, to
flag a conflict with the message (`other`); nothing it returns can change it.

**The request** carries an id chosen by the client. It is stored with a hash of its content before
the model is called, under a unique constraint. The same id with the same content returns the stored
proposal; the same id with other content is an error. A request left without a decision by a crash
becomes a `deny`.

**The gate** is a pure function of the answer, the request, facts read from our own records, the
current time and a versioned policy. It collects every reason; `deny` wins over `needs_approval`.
- `deny`: not a payout request, unknown recipient or `none`, route not available, over the period's
  unused cap, or a model failure.
- `needs_approval`: the name check below fails, over the automatic limit for one payout or for one recipient in one period, any
  risk other than `none`, confidence below `high`, no earlier paid payout to this recipient, or the
  same recipient and amount within the duplicate window.
- `auto`: everything else.

The model's risk and confidence can only make a verdict stricter. They never grant anything.

**Name check.** Code matches the message against each family member's stored names and aliases, as
whole words, ignoring case, after Unicode normalisation. `auto` needs exactly one member matched and
that member to be the one the model picked. No name ("my son"), two names or another name means
`needs_approval`. It reads names only, never amounts.

**Repeat a past payment.** The parent may pick an earlier paid payment instead of writing a message.
Recipient and route are copied from our record, the amount is filled in and confirmed again, and no
model is called, so the name check and the model's risk and confidence do not apply. Every other
rule does: a repeat inside the duplicate window needs approval, and a member who was removed is
denied. A repeat is a new request with a new id and records which payment it copied.

**The exchange rate (L5).** The parent sets one confirmed rate in settings. It is part of the
policy, stored on the proposal when it becomes `permitted` and given to the payout workflow. A quote
more than 1% worse holds the claim, and the existing reconfirm step (ADR 0014) handles it;
reconfirming changes that claim, not the setting. With no rate set, a `PARTNER` request is denied.

**What the facts count.** The cap, the automatic totals and the duplicate window count paid claims,
claims still in progress and stored `auto` or approved proposals that have not started. Denied,
rejected, expired, failed and declined ones are not counted. "First payout" means no earlier **paid**
one.

`WALLET` is denied until slice 3, because nothing can pay it yet. It is never turned into a partner
payout.

## States

```mermaid
stateDiagram-v2
  [*] --> received
  received --> denied
  received --> awaiting_approval
  received --> permitted : auto
  awaiting_approval --> permitted : approved
  awaiting_approval --> closed : rejected or 24 h
  permitted --> started
  permitted --> closed : not started within 15 min
```

- **One lock per sender**, held in the database, around reading facts, deciding and storing. It
  covers the first decision and the approval, across processes.
- **A claim id exists only from `permitted`.** A denied proposal never has one.
- **The decision is stored before the payout starts.** If the process dies in between, a resume step
  takes `permitted` proposals only. If the ledger already knows the claim, it marks it `started` and
  starts nothing. Otherwise it starts it, or closes it when the decision is older than 15 minutes.
  The workflow id also rejects a second start (ADR 0011).
- **Approval** is used once. It names the proposal and binds recipient, amount, route and policy
  hash. It is refused unless the proposal is `awaiting_approval`, if the policy changed, or if the
  re-run gate gives a `deny` or a reason the parent has not seen. `deny` is final.
- **The period** is fixed when the proposal becomes `permitted`.
- This approval is not the guardian co-signature of I4.

**The cap** in the gate is an early answer only. The ledger reserve stays the authority.

## Consequences
- A message that names only the wrong family member still pays that person within the automatic
  limits. The name check catches a model that drifts from the message, and pasted text that adds a
  second name.
- A rate the parent set long ago stays in force until they change it; only a worse quote stops it.
- Every proposal leaves a receipt: request id, message, amount, every model attempt, facts, verdict,
  reasons, policy hash, model id, and for an approval its time and the re-run facts.
- The whole message and the first names go to the model provider, so a parent can send personal
  data by typing it. Keys, messages and model output are kept out of logs. The demo family is
  invented.
- Slice 2b has no login, so a receipt cannot prove who approved. The API listens on the local
  machine only, accepts only JSON and checks the Host and Origin headers, so that a web page cannot
  drive it.

## What would change this
- The evals show wrong recipients reaching `auto`: remove `auto` or tighten it.
- Self-reported confidence does not track accuracy (compared with agreement over repeated samples
  in the evals): replace or drop that rule.
- A hosted version: needs login, rate limits and a spend limit first.

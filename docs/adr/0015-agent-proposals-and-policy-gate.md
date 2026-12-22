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
- **No model, a form only.** Safe and simple, but no natural-language request. Kept as the baseline
  the evals compare against.

## Decision
The model returns a typed answer and never an amount, a route, an address or a transaction. Code
decides `auto`, `needs_approval` or `deny`, and only code starts a payout.

### What the parent and the model each provide

| Parent (confirmed input) | Model (closed answer) |
|---|---|
| message, at most 500 characters | intent: `payout_request \| change_limit \| question \| other` |
| amount: a digit string, more than zero, in USDC base units | recipient: an id from this sender's active members, or `none` |
| route: `WALLET \| PARTNER` | risk: `none \| duplicate \| unusual_amount \| unusual_recipient \| other` |
| | confidence: `low \| medium \| high` |

The answer is validated against a strict schema that rejects extra fields. A refusal, a cut-off
answer or a timeout is a failure and is not retried, so the SDK's own retries are turned off. A
complete but invalid answer is asked for once more. A failure is a `deny`. The model may see the
amount, to flag a conflict with the message (`other`); nothing it returns can change it.

**Checked before the model is called.** A bad amount or length is rejected. `WALLET` (until slice 3),
no confirmed exchange rate, or an amount over the unused cap is a `deny`, so no message leaves our
system for it. `WALLET` is never turned into a partner payout.

**The request id** is chosen by the client and is unique per sender. It is stored with a hash of all
request fields before the model is called. Only the caller that stored it calls the model. The same
id with the same content returns the stored proposal; with other content it is an error.

### The gate
A pure function of the answer, the request, facts from our own records, the current time and a
versioned policy. It collects every reason; `deny` wins over `needs_approval`. Reading the facts,
running the gate and writing the result happen in one database transaction under the sender's lock.

- `deny`: not a payout request, recipient unknown, removed or `none`, route not available, no
  confirmed exchange rate for a `PARTNER` payout, over the period's unused cap, or a model failure.
  The early checks above apply these same rules.
- `needs_approval`: the name check fails, more than the automatic limit for one payout or for one
  recipient in one period, any risk other than `none`, confidence below `high`, no earlier paid and
  unreversed payout to this recipient, or the same recipient and amount within the last 24 hours.
- `auto`: everything else.

The model's risk and confidence can only make a verdict stricter. They never grant anything.

**Name check.** Code matches the message against the names and aliases of every member, removed ones
included, as whole words, ignoring case, after NFKC normalisation, with word boundaries that
understand every script. `auto` needs exactly one member matched and that member to be the one the
model picked. No name, two names, another name, a word that mixes scripts, or any control or format
character (bidirectional overrides and zero-width characters included) means `needs_approval`.
Combining marks count as part of a word. It reads names only, never amounts.

**What the facts count.** Each claim once, by claim id: claims paid or in progress in the ledger,
plus `permitted` and `started` proposals the ledger does not know yet. Denied, closed, failed and
declined ones are not counted. A reversed payout gives cap back only as the ledger does (ADR 0012),
still counts towards the automatic totals and the duplicate check, and does not count as an earlier
paid payout.

### Repeat a past payment
The parent may pick an earlier paid, unreversed payment of their own instead of writing a message.
The request carries only that payment's id and the amount, confirmed again; recipient and route are
copied from our record, and any recipient, route or message sent with it is an error. No model is called, so the name
check and the model's risk and confidence do not apply. Every other rule does. The copied payment is
checked again, as still paid and unreversed, at approval.

### The exchange rate (L5)
The parent sets one confirmed rate in settings. It is part of the policy, stored on the proposal when
it becomes `permitted`, and given to the payout workflow. A quote more than 1% worse holds the claim
and the existing reconfirm step handles it (ADR 0014); reconfirming changes that claim, not the
setting.

## States

```mermaid
stateDiagram-v2
  [*] --> received
  received --> denied
  received --> awaiting_approval
  received --> permitted : auto
  awaiting_approval --> permitted : approved
  awaiting_approval --> denied : gate denies at approval
  awaiting_approval --> closed : rejected or 24 h
  permitted --> started : workflow takes it
  permitted --> closed : older than 15 min when taken
  started --> closed : ended without a reserve
```

- **Every change is conditional** on the state it expects, and is made under one lock per sender held
  in the database. A late model answer cannot overwrite a `denied` request. A `received` request is
  given up only after a deadline longer than the model timeout.
- **A claim id exists only from `permitted`.** A denied proposal never has one.
- **The decision is stored before the payout starts.** The workflow id comes from the claim id and
  rejects a second start (ADR 0011).
- **The workflow takes the proposal before it reserves anything:** in one step it moves it from
  `permitted` to `started`, or to `closed` if it became `permitted` more than 15 minutes ago, and
  then stops without reserving. It records its run id, so a retry of that same run succeeds and any
  other run is refused. If that run ends without a reserve, it moves the proposal to `closed`, so it
  stops counting against the limits. A resume step runs on a timer, only starts the workflow again
  for `permitted` proposals and never closes one.
- **Approval** is used once. It names the proposal and binds recipient, amount, route and policy
  hash and period. It is refused after 24 hours by the database clock, if the proposal is not
  `awaiting_approval`, or if the policy changed. A `deny` on the re-run moves the proposal to
  `denied`. A new reason or a new period is stored and shown, and the parent approves again.
- **The period** (UTC, ADR 0005) is fixed when the proposal becomes `permitted`; the claim carries its
  scope, so the ledger reserves against that period.
- This approval is not the guardian co-signature of I4.

The cap in the gate is an early answer only. The ledger reserve stays the authority.

## Consequences
- A message that names only the wrong member, or says "do not send to" one, can still pay that member
  within the automatic limits if the model reads it wrongly. The name check catches a model that
  drifts from the names, and pasted text that adds a second one.
- A rate set long ago stays in force until the parent changes it; only a worse quote stops it.
- `PayoutWorkflow` gains one step before the reserve, added so that running histories still replay.
- Members have no payout destination yet. When they do, changing one must count as a first payout.
- Every proposal leaves a receipt: the request, every model attempt, the facts, verdict, reasons,
  policy hash, rate, model id, period, claim id, approval or repeat details and times.
- The message, the members' first names and their aliases go to the model provider, so a parent can
  send personal data by typing it. Keys, messages, names and model output are kept out of logs and
  out of workflow inputs. The demo family is invented.
- Slice 2b has no login, so a receipt cannot prove who approved. The API listens on the loopback
  address only, checks Host and Origin on reads and writes, rejects a `null` origin, allows no
  cross-origin access, accepts only JSON and escapes stored text when shown. Other programs on the
  same machine are not stopped.

## What would change this
- The evals show wrong recipients reaching `auto`: remove `auto` or tighten it.
- Self-reported confidence does not track accuracy (compared with agreement over repeated samples in
  the evals): replace or drop that rule.
- A hosted version: needs login, rate limits and a spend limit first.

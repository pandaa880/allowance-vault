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

| Parent (confirmed input)                                   | Model (closed answer)                                                     |
| ---------------------------------------------------------- | ------------------------------------------------------------------------- |
| message, at most 500 characters                            | intent: `payout_request \| change_limit \| question \| other`             |
| amount: a digit string, more than zero, in USDC base units | recipient: an id from this sender's active members, or `none`             |
| route: `WALLET \| PARTNER`                                 | risk: `none \| duplicate \| unusual_amount \| unusual_recipient \| other` |
|                                                            | confidence: `low \| medium \| high`                                       |

The answer is validated against a strict schema that rejects extra fields. A refusal, a cut-off
answer or a timeout is a failure and is not retried, so the model adapter never retries by itself. A
complete but invalid answer is asked for once more. A failure is a `deny`. The model may see the
amount, to flag a conflict with the message (`other`); nothing it returns can change it.

**Checked before the model is called.** A bad amount or length is rejected. `WALLET` (until slice 3),
no confirmed exchange rate or one older than 30 days, or an amount over the unused cap is a `deny`, so no message leaves our
system for it. `WALLET` is never turned into a partner payout.

**The request id** is chosen by the client and is unique per sender. It is stored with a hash of all
request fields before the model is called. Only the caller that stored it calls the model. The same
id with the same content returns the stored proposal; with other content it is an error.

### The gate

A pure function of the answer, the request, facts from our own records, the current time and a
versioned policy. The policy hash covers the gate and name-check version, the limits, the time
windows, the enabled routes and the confirmed rate with the time it was set. It collects every reason; `deny` wins over `needs_approval`.
**Writing a decision** is one `READ COMMITTED` transaction. It takes the sender's lock first, and
only then reads. One statement reads the agent's rows (policy and settings, every member with old names,
a copied payment, the proposals) and one value of `clock_timestamp()`, used for every time and period in that decision; then
one read-only ledger snapshot gives the ledger facts, and the agent rows cannot change under the lock in between.
Member and settings changes take the same lock. The workflow does not take it. The database enforces the rules too, so a locking mistake fails loudly and pays once:

- one proposal per sender and request id;
- decisions are numbered per proposal, and the highest number is the newest;
- at most one final decision (`permitted`, `denied` or `closed`), and nothing after it;
- a claim id exists exactly on a `permitted` decision, and is unique.

- `deny`: not a payout request, recipient unknown, removed or `none`, route not available, no
  confirmed exchange rate, or one older than 30 days, for a `PARTNER` payout, over the period's unused cap, or a model failure.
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
Every kind of combining mark counts as part of a word, spacing
vowel signs in Indic scripts included. Control and format characters are looked for both before and
after normalisation. A letter in a script that no member name or alias uses, such as a Cyrillic word
among Latin names, also means `needs_approval`. So do other invisible characters, such as variation
selectors. There is no confusables table: look-alikes within one script ("l" and "I") are not caught,
nor is a whole look-alike word in a second script that some member's name really uses. It reads names only, never amounts.

**What the facts count.** Each claim once, by claim id. A claim the ledger shows as `failed` is not
counted; that covers a refused reserve, a declined or expired hold and a failed payout. A
`permitted` proposal counts while the ledger does not show it `failed`. The gate subtracts it from
the unused cap itself, in its stored period, only while the ledger has no reserve entry for its claim
id; after that the ledger's figure already includes it. A reversed payout gives cap back only as the
ledger does (ADR 0012), still counts towards the automatic totals and the duplicate check, and does
not count as an earlier paid payout.

### Repeat a past payment

The parent may pick an earlier paid, unreversed payment of their own instead of writing a message.
The request carries only that payment's id and the amount, confirmed again; recipient and route are
copied from our record, and any recipient, route or message sent with it is an error. No model is called, so the name
check and the model's risk and confidence do not apply. Every other rule does. The copied payment is
checked again at approval; if it is no longer paid and unreversed, or is not this sender's, the verdict
is `deny`.

### The exchange rate (L5)

The parent sets one confirmed rate in settings. It is part of the policy, stored on the proposal when
it becomes `permitted`, and given to the payout workflow. A quote more than 1% worse holds the claim
and the existing reconfirm step handles it (ADR 0014); reconfirming changes that claim, not the
setting.

A rate expires 30 days after the parent last set it: from then on a `PARTNER` request or approval
is denied until it is set again; so is a rate dated in the future. A proposal already `permitted` keeps the rate stored on it.

**Every answer is stored.** A request refused by the early checks is stored under its request id
with a `denied` decision before the reply, under the same lock, so sending it again cannot later
succeed. A repeat naming a payment that is missing, not this sender's, or not paid and unreversed is
stored the same way, and reveals nothing about that payment. Renaming a member keeps the old names
for the name check.

## States

A proposal is only about permission. What happens to the money afterwards is recorded by the ledger
and the workflow, and nowhere else.

```mermaid
stateDiagram-v2
  [*] --> received
  received --> denied
  received --> awaiting_approval
  received --> permitted : auto
  awaiting_approval --> permitted : approved
  awaiting_approval --> awaiting_approval : something changed
  awaiting_approval --> denied : gate denies at approval
  awaiting_approval --> closed : rejected or 24 h
```

- **Decisions are append-only.** Each gate run adds one, with its own id; the newest is the state.
- **One lock per sender**, held in the database, around reading facts, deciding and writing. A late
  model answer cannot overwrite a `denied` request. A `received` request has a deadline longer
  than both model attempts together. A timer, or a retry of the same request, denies it after that;
  the timer works from the stored rows, so a restart does not lose it. A model answer is accepted only if,
  under the lock, no decision exists and the clock is before the stored deadline. Otherwise the answer
  is dropped. If no decision exists yet, `denied` is stored, whether or not the timer has run; if one
  exists, nothing is written.
- **A claim id exists only from `permitted`.** `permitted`, `denied` and `closed` are final.
- **The decision is committed before the payout starts** (the transaction ends first, then the
  workflow is started), and only a `permitted` proposal starts one.
  Claim, amount, period and rate are read from the stored proposal. The workflow id comes from the
  claim id and rejects a second start (ADR 0011).
- **If the start fails,** a resume step, driven from the stored proposals, tries again for 15 minutes.
  It first looks for the claim in the ledger, and "already started" counts as success. The manual
  start does the same, so a finished claim is not run again. After that the proposal is listed
  as stuck and a person starts it by command. Nothing closes a `permitted` proposal, so no cleanup
  can race a payout.
- **Approval** names the newest decision, so it covers exactly the reasons, period, recipient,
  amount and route the parent saw. It is refused if that decision is no longer the newest, if the
  policy or the recipient's name changed, or 24 hours after the proposal's first decision; a later decision does not restart
  that clock. Rejection and expiry are stored as decisions too. A `deny` on the re-run is stored and final. A new reason,
  period, policy or name is stored as a new decision, and the parent approves that one. These are saved even
  though the call reports a refusal. A refused approval never permits: any result other than `deny`
  is stored as `awaiting_approval` with no claim id, even if the re-run alone would say `auto`. A second click therefore
  cannot accept something unseen. The decision keeps the recipient's name as shown; the screen shows
  name, amount and route apart from the message, with hidden characters made visible.
- All time limits use the database clock.
- **The period** (UTC, ADR 0005) is fixed when the proposal becomes `permitted`; the claim carries its
  scope, so the ledger reserves against that period.
  Period `p<index>` is the number of whole 30-day steps since the database time of the sender's first policy version, its scope is `<senderId>:p<index>`, and with no policy the verdict is `deny`.
- This approval is not the guardian co-signature of I4.

The cap in the gate is an early answer only. The ledger reserve stays the authority.

## Consequences

- A message that names only the wrong member, or says "do not send to" one, can still pay that member
  within the automatic limits if the model reads it wrongly. The name check catches a model that
  drifts from the names, and pasted text that adds a second one.
- The parent must set the rate again at least every 30 days, or partner requests are refused.
- `PayoutWorkflow` and the ledger's money code do not change.
- A `permitted` proposal whose payout can never start keeps holding its cap. That is the price of
  never releasing by timeout; the stuck list shows it.
- A payout that was started runs when a worker is available, however late, as today.
- Members have no payout destination yet. When they do, changing one must count as a first payout.
- Every proposal leaves a receipt: the request, every model attempt, the facts, verdict, reasons,
  policy hash, rate, model id, period, claim id, approval or repeat details and times.
- The message, the members' first names and their aliases go to the model provider, DeepSeek, so a parent can
  send personal data by typing it. Keys, messages, names and model output are kept out of logs and
  out of workflow inputs. The demo family is invented.
- Slice 2b has no login, so a receipt cannot prove who approved. The API listens on the loopback
  address only, checks Host and Origin on reads and writes, rejects a `null` origin, allows no
  cross-origin access, accepts only JSON, escapes stored text when shown and forbids being framed (`frame-ancestors
  'none'`). Approval, settings and member changes have the same guards. Other programs on the
  same machine are not stopped.

## What would change this

- The evals show wrong recipients reaching `auto`: remove `auto` or tighten it.
- Self-reported confidence does not track accuracy (compared with agreement over repeated samples in
  the [evals](../../packages/agent/evals/cases.json), see [packages/README.md](../../packages/README.md)):
  replace or drop that rule.
- A hosted version of this service, with `auto` or approvals on our server: needs login, rate limits and a spend limit first. The hosted demo has no `auto` and no approvals on our server: there the model only fills in a form that the sender completes and signs ([ADR 0020](0020-app-and-hosted-demo.md)).
- The model's answer gains a `purpose` from a fixed list for the app. It changes no verdict. The evals must cover it before it is used.

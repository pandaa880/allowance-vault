# 0014 — FX quote policy (quote lifetime, tolerance, who carries a move)

- **Status:** accepted
- **Date:** 2026-12-09

> Decided by the user on 2026-12-09. Draft text by the AI. Legal guardrail: the stablecoin leg is
> offshore; INR moves only through licensed partners; the partner here is a mock. Not legal advice.

## Context
On the partner route a claim in USDC becomes INR at the partner. Between "the family asks" and "the
partner pays" a rate can move. Someone carries that move: the sender, the family or us. OQ-07 asked
when the rate is locked and who pays. ADR 0011 gave a default and left it open; FR-24 and L5 name it.
The ledger (ADR 0012) counts in USDC base units and must stay conserved whatever the policy decides.

## Options
1. **Quote before release and bind it.** The partner quotes USDC→INR with an expiry. The quote is
   bound to the claim before the payout starts. Cost: a claim can wait on an expired quote.
2. **Re-quote after release, sender absorbs.** Pay first, price later. Cost: the family cannot know
   what it will receive, and the sender's exposure has no bound.
3. **Hold until confirmed.** On expiry or a big move, stop and ask the family again. Cost: one more
   step for the family. This is the answer to an expired or moved quote in option 1.
4. **Family or we absorb the move (rejected).** The family has no say over the rate and a tiny
   allowance; we hold no funds and must not take open FX risk (invariant 1, legal guardrail).

## Decision
Options 1 and 3 together, with the sender carrying any move once the payout has started.
- The partner quotes USDC→INR with an expiry. Quote lifetime **60 seconds**, tolerance **1 %**.
- Both are config per route in a versioned `QuotePolicy`. Its id, version and config are
  **snapshotted on the claim** when the quote is bound (the ADR 0012 data model already has this
  link). Slice 2 ships one policy.
- **Before the payout starts:** an expired quote, or a rate that has moved past tolerance, puts the
  claim in `fx_hold`. It stays there until the family re-confirms (workflow signal `reconfirm`),
  which fetches a new quote and binds it. Nothing is sent while the claim is held.
- **After the payout starts on a valid quote:** the sender carries any move. The family does not
  re-confirm something already sent.
- **Ledger effect.** The ledger stays in USDC base units. The sender carrying a move changes the INR
  the family receives, not the USDC posting. The quote rate and the actual rate are stored on the
  claim for audit. An `fx_adjustment` entry is posted only if the partner debits a different USDC
  amount than reserved; the mock does not do this, so it is not expected.
- The core, not the policy, enforces conservation (ADR 0012); the policy returns decisions only
  (`proceed | hold | requote`).

```mermaid
stateDiagram-v2
  [*] --> quoted: quote bound (60 s, 1 %)
  quoted --> started: payout starts, quote valid
  quoted --> fx_hold: quote expired or rate moved past 1 %
  fx_hold --> quoted: reconfirm (new quote)
  started --> [*]: sender carries any move
```

## Consequences
- **Easier:** the family sees a price before money leaves; the sender's risk is bounded by the quote
  lifetime and tolerance plus the time to pay; L5 is testable: no payout starts on an expired or
  out-of-tolerance quote.
- **Harder:** a new claim sub-state (`fx_hold`) and a `reconfirm` signal; the claim stores quote and
  actual rate; tests need a controllable clock and rate source.
- **Rules out:** the family or us absorbing a move; a payout that starts without a bound quote.
- **Open:** whether slow rails need a cap on the sender's exposure (OQ-07, ADR 0011 placeholder);
  figures for the exposure window are in OQ-07.
- L5 in `../05-invariants.md` reads as: "before the payout starts, an expired quote or a move past
  tolerance never starts a payout without re-confirmation; after it starts on a valid quote the
  sender carries the move".

## What would change this
- A real partner that cannot quote with an expiry, or that settles a different USDC amount often
  (then `fx_adjustment` becomes the normal path).
- Rail times that make a 60 s lifetime or a 1 % tolerance clearly wrong in the demo.
- A legal view that the sender may not carry the move.

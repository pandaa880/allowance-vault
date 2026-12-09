# 0014 — FX quote policy (consent band, quote lifetime, who carries a move)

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
   - 3a. Hold on any expiry (first draft of this ADR). Cost: our own pipeline (finality, indexer,
     workflow, about 55 s worst case, OQ-07) is close to a 60 s quote, so normal latency alone would
     hold many claims.
   - 3b. **Re-quote on expiry; hold only when the new rate leaves the band the family agreed to.**
     Providers keep these two clocks apart: the partner's quote expiry is the partner's pricing risk
     and is renewed automatically; the customer's consent is a price band, and only leaving it needs
     the customer again. Cost: the family's confirmed rate must be stored as the band anchor.
     Checked 2026-12-09: [Wise](https://wise.com/help/articles/2448203/whats-a-guaranteed-rate)
     guarantees a rate for 2–48 hours and uses the live rate if funds arrive late;
     [Stripe FX Quotes](https://docs.stripe.com/currencies/localize-prices/fx-quotes-api) locks for
     5 min, 1 h or 24 h at a rising premium and invalidates a transfer quote once the rate moves past
     1 %; [Circle CPN](https://developers.circle.com/cpn/concepts/quotes.md) quotes expire and are
     requested again.
4. **Family or we absorb the move (rejected).** The family has no say over the rate and a tiny
   allowance; we hold no funds and must not take open FX risk (invariant 1, legal guardrail).

## Decision
Options 1 and 3b together, with the sender carrying any move once the payout has started.
- **Two clocks.** The partner's quote has a lifetime (**60 s** in the mock). The family confirms a
  rate, which anchors a **consent band of ±1 %**.
- The partner quotes USDC→INR with an expiry; the family sees and confirms that rate.
- Both are config per route in a versioned `QuotePolicy`. Its id, version and config are
  **snapshotted on the claim** when the quote is bound (the ADR 0012 data model already has this
  link). Slice 2 ships one policy.
- **Before the payout starts:** an expired quote is re-quoted automatically. If the new rate is
  within 1 % of the confirmed rate, the new quote is bound and the payout goes ahead. If it is
  outside the band, the claim goes to `fx_hold` until the family re-confirms (workflow signal
  `reconfirm`), which sets a new anchor. Nothing is sent while the claim is held.
- **Rate source.** The partner's quote is the only binding rate. In slice 2 the mock partner owns
  it: a configured base rate plus a spread, with a test hook to move it. Free reference rates
  ([Frankfurter](https://frankfurter.dev/), daily ECB/central bank data, no key;
  [ECB](https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html)
  includes INR; Pyth has `FX.USD/INR` and `Crypto.USDC/USD` feeds) are for display or sanity checks
  only, never for settlement; none is used before slice 4.
- **Detection by push.** The release is detected by a Solana websocket subscription
  (`signatureSubscribe` / `logsSubscribe`) at `finalized`, with polling as the fallback, so the
  window is mostly chain finality, not a poll interval.
- **After the payout starts on a valid quote:** the sender carries any move. The family does not
  re-confirm something already sent.
- **Ledger effect.** The ledger stays in USDC base units. The sender carrying a move changes the INR
  the family receives, not the USDC posting. The quote rate and the actual rate are stored on the
  claim for audit. An `fx_adjustment` entry is posted only if the partner debits a different USDC
  amount than reserved; the mock does not do this, so it is not expected.
- The core, not the policy, enforces conservation (ADR 0012); the policy returns decisions only
  (`proceed | hold | requote`). The band check compares against the family's confirmed rate, never
  against the previous quote, so repeated re-quotes cannot drift the rate step by step.

```mermaid
stateDiagram-v2
  [*] --> quoted: quote bound (60 s, 1 %)
  quoted --> started: payout starts, quote valid
  quoted --> quoted: quote expired, new rate within 1 % of confirmed (re-quote)
  quoted --> fx_hold: new rate outside 1 % of confirmed
  fx_hold --> quoted: reconfirm (new anchor)
  started --> [*]: sender carries any move
```

## Consequences
- **Easier:** the family sees a price before money leaves; the sender's risk is bounded by the quote
  band plus the time to pay; holds happen only when the price really moves, not because our pipeline
  is slow; L5 is testable: no payout starts on an expired quote or outside the band.
- **Harder:** a new claim sub-state (`fx_hold`) and a `reconfirm` signal; the claim stores quote and
  actual rate; tests need a controllable clock and rate source.
- **Rules out:** the family or us absorbing a move; a payout that starts without a bound quote.
- **Open:** whether slow rails need a cap on the sender's exposure (OQ-07, ADR 0011 placeholder);
  figures for the exposure window are in OQ-07.
- L5 in `../05-invariants.md` reads as: "a payout starts only on an unexpired quote within the band
  the family confirmed; outside it, never without re-confirmation; after it starts the sender
  carries the move".

## What would change this
- A real partner that cannot quote with an expiry, or that settles a different USDC amount often
  (then `fx_adjustment` becomes the normal path).
- Rail times that make a 60 s lifetime or a 1 % tolerance clearly wrong in the demo.
- A legal view that the sender may not carry the move.

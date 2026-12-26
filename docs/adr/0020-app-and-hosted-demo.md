# 0020 — The app and the hosted demo

- **Status:** accepted
- **Date:** 2026-12-26
- **Updated:** 2026-12-26: person links, hosted plain-words requests, purposes as routes

## Problem

Slice 4 puts four views on top of the program and lets a stranger try it in a browser. That adds four things the project did not have: keys on a visitor's device and in links, a public endpoint that spends our SOL, another that spends our DeepSeek balance, and screens that can say more than the chain proves.

## Decision

### Two demos, one app

|                            | Hosted               | Local                                    |
| -------------------------- | -------------------- | ---------------------------------------- |
| Route                      | wallet               | partner, and wallet                      |
| Cluster                    | devnet, `demo` build | a validator on the machine, `demo` build |
| Server state               | none                 | Postgres and Temporal                    |
| Plain-words requests       | yes, always a form   | yes, with the policy gate of ADR 0015    |
| Payee details, fault panel | no                   | yes                                      |

- One command starts the local demo. It needs Docker and the Solana and Temporal CLIs, because approved claims on chain start the payouts (ADR 0018).
- The `demo` build has minutes where the normal one has days (ADR 0016). Every page says which build and which network it is on (devnet, or a local validator), that the tokens are test tokens, and that it is not a real remittance product. The recorded run of slice 3 used the normal build.

### Keys

1. Each role has its own key, made in the sender's browser. No key ever reaches a server. Browsers sign with **non-extractable** WebCrypto keys; one without support for that gets a message, never another way of signing.
2. **The sender's key is never copyable** and never in a link. The family's and the guardian's keys are: the sender's browser also keeps their seeds, because links need them.
3. A role switcher lets one person play all roles.
4. The sender may connect a wallet of their own instead. The other roles use demo keys.
5. Clearing the browser loses the keys, and the test tokens with them. The page says so. Recovery for real families is not solved here.

### Person links

The sender can send the family member and the guardian a link, or show it as a QR code. It opens on any device with that person already chosen.

- **The link carries that person's key.** After the `#` it holds a format version, the role, the allowance address and the seed. Browsers do not send that part to a server. The allowance must exist first.
- **On opening,** the page reads the link and at once removes that part from the address bar, before anything else runs. It then checks on chain that the allowance exists, is for the demo's mint and names this key in this role. Only then, and after the person presses Continue, does it store the key as non-extractable, under that allowance. It never replaces a key already there for another allowance.
- **Whoever has the link is that person,** and two devices may hold the same key. Chat apps and browser history may keep the link. The page says so before sending it.
- The page with a link in it loads no script, font or analytics from another origin, and a content security policy enforces that. An error report never contains the address.

What a leaked link can do is what ADR 0016 lets a stolen key do, and no more:

| Link     | Can                                                                    | Cannot                                             |
| -------- | ---------------------------------------------------------------------- | -------------------------------------------------- |
| Family   | ask up to the monthly limit; use test USDC that arrived in that wallet | pay a new destination, or pass the threshold alone |
| Guardian | approve or reject, cancel loosenings, undo a tightening, resign        | take money, or change where it goes                |

The sender ends a family link at once by revoking the spender. Ending a guardian link means replacing the guardian, which waits (minutes in the `demo` build).

**What this gives up:** the sender's browser knows the guardian's key. So in this demo the guardian does not protect against a sender's device that was taken over. The page says so. In a real product each person makes their key on their own device and only the address travels.

### Purposes are routes

A claim does not record what the money is for, and the hosted demo has no database, so a guardian on another device could not see it. A new hosted allowance therefore gets four wallet routes in a fixed order, all to the family member's wallet: groceries, school, medicine, home (ADR 0003). The app reads the purpose from the route number and says "chosen by" whoever asked. It proves the choice, not what was bought. Purposes are public on chain like the amounts, and the setup page says so.

### Plain-words requests on the hosted demo

The sender types a message, a model reads it, and the page fills in a form. ADR 0015 asks for a login, rate limits and a spend limit before hosting. The login was for two things that are not here: payouts without a person (`auto`) and approvals on our server.

1. **Nothing is automatic.** Every answer becomes a form that the sender completes and signs. The amount is always typed by the sender; the model never returns one. The program then applies the limit and the guardian threshold.
2. The server function takes only the message, at most 500 characters. The demo's names are fixed on the server. It answers with the closed schema of ADR 0015 plus a purpose from the four above or `none`, checked by the same name check. Anything unclear gives an empty form and a reason, never a guess.
3. The form shows the message next to the recipient. If the message contains a number that differs from the typed amount, code points that out and asks once more.
4. **Spending:** DeepSeek is prepaid and refuses calls when the balance is used up, so the balance is the hard limit. It has no documented limit per key. So the hosted demo uses its own DeepSeek account with a small balance and no automatic top-up; if a separate account is not possible, the feature stays off there. Input and output length are capped, there is one attempt per message, a rate limit per IP address, and a switch that turns it off.
5. When it is off, over its limit, slow or failing, the page offers the empty form. Nothing else depends on it, and it shares no key with the sponsor.
6. The page says before sending that the text goes to DeepSeek and asks for no private details. The message, the names and the answer are not stored or logged by us. ADR 0015's receipts exist only in the local demo.

### The sponsor: one public endpoint with a funded key

The sponsor pays network fees, and gives a new demo sender its start: test USDC, and the SOL for its accounts and rent reserve, which the fee payer must not pay (ADR 0016).

It signs a transaction only if all of these hold, judged on the bytes it signs:

1. Its key is the fee payer and appears in **no** instruction, not even as a read-only account. Otherwise a visitor could name it as the funder or the sender.
2. Every instruction is on a short list: the ones of our program that the app uses, at most one compute-unit limit and one price below fixed caps, and the idempotent creation of a token account for the demo's own mint, paid by the role that signs. No other token or system instruction, no program-pause or config instruction, no address lookup table, no unknown version and no bytes left over.
3. Every other required signature is present and verified, and simulating the transaction succeeds.

**The sponsor signs and never sends.** The browser stores the message with the role's signature before it asks. It gets the full bytes back, stores them, and only then sends them. If the answer is lost it asks again with the same message, and Ed25519 gives the same signature. So a lost answer never leads to a second `fund` or `withdraw` (ADR 0017).

The starting gift is built by the server alone: fixed amounts, one per address, checked on chain. Addresses are free, so that check stops accidents and not attackers. What limits an attacker:

- a rate limit per IP address, on signing and on the gift. The server keeps no state, so the host's firewall enforces it. It slows an attacker and is not a guarantee;
- **the key itself holds at most about 0.5 SOL,** refilled by hand. Losing all of it stops the demo and harms nobody. The page then says the demo is out of fuel. Each new sender uses some of it for account rent, so it has to be watched.

The key is made for this purpose. It is not the deployer and holds no role in the program. A second key mints the demo's token. The server checks the genesis hash and refuses to start on any cluster but devnet.

### Reading

- Every open device asks again every few seconds while it is visible, so one device sees what another did. Answers may be cached for about two seconds per allowance. Reading and landing have a rate limit per IP address too.
- The hosted views read the chain through a server function that hides the RPC key. It takes an allowance address and returns that allowance with its vault balance, rent reserve, routes, claims, queued change and events, the program's pause state, and the chain's clock. Countdowns use that clock and not the browser's.
- A second function serves landing (ADR 0017): a recent blockhash, sending bytes that carry the sponsor's signature or are for our program only, and the expiry check. All of it goes to one node that keeps history. Neither function is a general RPC proxy.
- Everything it returns is public anyway: on chain, anyone can read any allowance. So the hosted demo has no per-role access, and the page does not pretend otherwise.
- In the browser TanStack DB holds the rows. In the local demo Electric may feed the ledger's side, through a proxy with a fixed list of tables and columns. It is the first thing to drop.
- **Payee details never come back to a browser.** The family enters them, and afterwards every view shows only a masked form.

### Saying only what is true

- Nothing that touches money or rules is optimistic. A transaction shows as submitted, confirmed, then finalized; a partner payout as sent to the partner, then confirmed by the partner. Filters and unsent forms are instant.
- A transaction that did not land follows ADR 0017: the same bytes are sent again until their expiry is proven, and only then may the person sign a new one.
- The receipt on the wallet route is the finalized transaction and its event. On the partner route it is the partner's signed confirmation, marked SIMULATED.
- **A queued change of guardian or withdrawal account, and a guardian's resignation, are shown loudly on every view,** with the time left and only the actions that person really has: the sender can cancel a queued change and withdraw, the guardian can cancel a new withdrawal account but not their own replacement. For a change of guardian this is the only protection when the sender's key is stolen (ADR 0016). It works only while somebody has the app open: there is no email or push message.

### Payee details at rest

Encrypted with a key that is not in the database, and deleted once the claim is over and its reversal can no longer be booked. The biller hash stays on chain and says nothing without its salt, which is deleted too. "Over" means refunded, cancelled, rejected, expired, or past the 30 days in which a confirmed payout can be reversed. The details and the salt never enter logs, events, workflow history or a table that Electric reads.

### Program updates

On devnet one key can update the program. This is a recorded exception to ADR 0008 and 0016, which ask for a multisig, and holds only while there is nothing of value in it.

## Consequences

- **If the server is taken over,** it can spend the sponsor's SOL, mint test USDC and show false data. It can also serve a page that misuses the browser's keys, or copies the ones in links, as any web app can. With a wallet of their own, the sender sees what they sign.
- Somebody can use up the DeepSeek balance. Then typed requests stop and the form remains.
- If the RPC node lies, the hosted views lie. There is no second source.
- The hosted demo shows the program's rules and the flow. It does not show the ledger, the payout workflow or the reconciliation. Those are in the local demo and the video.

## Not chosen

- **Hosted Postgres and Electric:** the wallet route has nothing to store, and free tiers for both are not verified.
- **Kora:** one endpoint with a short list of rules does what the demo needs.
- **CopilotKit:** one request with one answer needs a card, not a chat. A chat can be tried after this slice.
- **An invitation that makes the key on the invited device:** safer, but the address has to travel back, by hand or through a server that keeps state, before the allowance can name it. Right for a product, too slow for a two-minute demo.
- **Sending the purpose in the link or a database:** the route carries it already.
- **Shortened waits only in the page:** the program decides, so the page cannot shorten them.

## What would change this

Real users: then keys made on each person's own device, a login, key recovery, alerts that reach a person who is not looking, a multisig and an audit come first.

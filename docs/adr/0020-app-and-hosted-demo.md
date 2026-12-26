# 0020 — The app and the hosted demo

- **Status:** accepted
- **Date:** 2026-12-26

## Problem

Slice 4 puts four views on top of the program and lets a stranger try it in a browser. That adds three things the project did not have: keys on a visitor's device, a public endpoint that spends our SOL, and screens that can say more than the chain proves.

## Decision

### Two demos, one app

|                                                  | Hosted               | Local                                    |
| ------------------------------------------------ | -------------------- | ---------------------------------------- |
| Route                                            | wallet               | partner, and wallet                      |
| Cluster                                          | devnet, `demo` build | a validator on the machine, `demo` build |
| Server state                                     | none                 | Postgres and Temporal                    |
| Plain-words requests, payee details, fault panel | no                   | yes                                      |

- One command starts the local demo. It needs Docker and the Solana and Temporal CLIs, because approved claims on chain start the payouts (ADR 0018).
- The `demo` build has minutes where the normal one has days (ADR 0016). Every page says which build and which network it is on (devnet, or a local validator), that the tokens are test tokens, and that it is not a real remittance product. The recorded run of slice 3 used the normal build.
- Plain-words requests are not hosted: ADR 0015 asks for a login, rate limits and a spend limit first.

### Keys

1. Each role has its own key, made in the browser and kept there as a **non-extractable** WebCrypto key. A script on our page could use it, but not copy it. It never reaches a server. A browser without support for this gets a message, never a weaker key.
2. A role switcher lets one person play all roles. The page says what that does not show: that the guardian is somebody else.
3. A real second person can be the guardian. They open a link on their own device, which makes a key there and shows its address. The sender enters that address when creating the allowance. The link carries no secret.
4. The sender may connect a wallet of their own instead. The other roles use demo keys.
5. Clearing the browser loses the keys, and the test tokens with them. The page says so. Recovery for real families is not solved here.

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

- **If the server is taken over,** it can spend the sponsor's SOL, mint test USDC and show false data. It can also serve a page that misuses the browser's keys, as any web app can. With a wallet of their own, the sender sees what they sign.
- If the RPC node lies, the hosted views lie. There is no second source.
- The hosted demo shows the program's rules and the flow. It does not show the ledger, the payout workflow or the reconciliation. Those are in the local demo and the video.

## Not chosen

- **Hosted Postgres and Electric:** the wallet route has nothing to store, and free tiers for both are not verified.
- **Kora:** one endpoint with a short list of rules does what the demo needs.
- **CopilotKit:** one request with one answer needs a card, not a chat. A chat can be tried after this slice.
- **Shortened waits only in the page:** the program decides, so the page cannot shorten them.

## What would change this

Real users: then a login, key recovery, alerts that reach a person who is not looking, a multisig and an audit come first.

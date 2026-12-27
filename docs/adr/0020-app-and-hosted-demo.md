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

1. Each role has its own key, made in the sender's browser (the sender may use a wallet instead, see 4). No key ever reaches a server of ours. Browsers sign with **non-extractable** WebCrypto keys; one without support for that gets a message, never another way of signing.
2. **The sender's key is never copyable** and never in a link. The family's and the guardian's keys are: the sender's browser also keeps their seeds, because links need them. So **every page of the app,** not only the one that opens a link, loads no script, font, image or analytics from another origin, and a content security policy enforces that. It also forbids inline scripts without a nonce, framing and requests to anywhere else. QR codes are drawn in the browser.
3. A role switcher lets one person play all roles.
4. The sender may connect a wallet of their own instead. The other roles use demo keys.
5. Clearing the browser loses the keys, and the test tokens with them. The page says so. Recovery for real families is not solved here.

### Person links

The sender can send the family member and the guardian a link, or show it as a QR code. It opens on any device with that person already chosen.

- **The link carries that person's key.** After the `#` it holds a format version, the role, the allowance address and the seed. Browsers do not send that part to a server. The allowance must exist first.
- **On opening,** the page reads the link and at once replaces the address without that part, so Back does not bring it back, before the app starts. A link with the role "sender" or an unknown version is refused. The page then checks on chain that the allowance belongs to our program, is for the demo's mint and names this key in this role. If a check fails or cannot be done, nothing is stored. The link stays in memory, so the page can offer to try again.
- **Before Continue** it names the role and the allowance's address, and warns if another allowance is open on this device. Every screen shows which one is open, with a way back to the others. Each tab keeps its own.
- **Continue stores the key** as non-extractable, under allowance, role and public key. Nothing stored is ever overwritten.
- **Whoever has the link is that person,** and two devices may hold the same key. Chat apps, clipboards, screenshots of the QR code, browser history and browser extensions may keep or read it. The page says so before sending it, and says to send the two links in separate chats. An error report never contains the address.

What somebody with a leaked link can do:

| Link     | Can                                                                                                                                            | Cannot                                                            |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Family   | ask up to the limit in every period, up to the threshold without anyone else; cancel a waiting claim; send test USDC from that wallet anywhere | make the vault pay a new destination, or pass the threshold alone |
| Guardian | approve or reject, cancel a queued loosening or a new withdrawal account, undo a tightening, resign                                            | take money, or change where it goes                               |
| Both     | ask and approve up to the limit in every period                                                                                                | pass the limit, or the higher one an undo restores                |

**Ending a family link takes two steps.** Revoking the spender stops new requests from it at once. But the same key owns the wallet that all routes pay, so the wallet stays with whoever has the link, and so does everything sent there later. A new spender does not change that, because a route's destination never changes. So the page's "End this link" revokes the spender and disables all four routes, which cannot be undone. Then the sender withdraws and starts a new allowance with new keys for the family member and the guardian. The sender's key stays. Each step can be continued after a crash. From the moment the spender is revoked or differs from the owner of that wallet, the app does not offer to send on those routes.

**Ending a guardian link** means replacing the guardian, which waits (minutes in the `demo` build). Until then that key can undo every new cut of the limit or the threshold, and every pause, so repeating those does not help. It cannot bring back a revoked spender or a disabled route. The sender can withdraw at any time, and that is the quick way out.

**What this gives up:** the sender's browser knows the guardian's and the family's keys. So in this demo the guardian does not protect against a sender's device that was taken over, even when the sender uses a wallet of their own: the two keys together can ask and approve up to the limit, every period. The page says so. In a real product each person makes their key on their own device and only the address travels.

### Purposes are routes

A claim does not record what the money is for, and the hosted demo has no database, so a guardian on another device could not see it. A new hosted allowance therefore gets four wallet routes in a fixed order, all to the family member's wallet: groceries, school, medicine, home (ADR 0003). The app reads the purpose from the route number and says "chosen by" whoever asked. It does so only if routes 0 to 3 all exist, are wallet routes and pay the token account of the allowance's first spender, so old claims keep their purpose after a revoke. The first spender comes from the event that created the allowance. If that event is missing, no purpose is shown. For any other layout, and for later routes, it says "no purpose recorded", because anyone can create an allowance outside the app. The guardian always sees where the money goes too. It proves the choice, not what was bought. Purposes are public on chain like the amounts, and the setup page says so.

### Plain-words requests on the hosted demo

The sender types a message, a model reads it, and the page fills in a form. ADR 0015 asks for a login, rate limits and a spend limit before hosting. The login was for two things that are not here: payouts without a person (`auto`) and approvals on our server.

1. **Nothing is automatic.** Every answer becomes a form that the sender completes and signs. The amount is always typed by the sender; the model never returns one. The program then applies the limit and the guardian threshold.
2. The server function takes only the message, at most 500 characters. The server gives the model exactly one name, the family member's, because an allowance pays exactly one wallet. Any other name gives an empty form. It accepts JSON from our own page only, limits the size of the request before reading it, and refuses any other field. It answers with the closed schema of ADR 0015 plus a purpose from the four above or `none`. Code runs the name check of ADR 0015 on the recipient. An intent other than a payout, a failed name check, any risk or a confidence below high gives an empty form and the reason, never a guess. If the purpose is `none`, none is selected and the sender must pick one before signing.
3. The form shows the message next to the recipient, with hidden characters made visible. If the message contains a number that differs from the typed amount, code points that out and asks once more.
4. **Spending:** DeepSeek is prepaid and refuses calls when the balance is used up, so the balance is the hard limit. It has no documented limit per key. So the hosted demo uses its own DeepSeek account with a small balance and no automatic top-up; if a separate account is not possible, the feature stays off there. Input and output length are capped, there is one attempt per message (ADR 0015 allows a second), a time limit, the rate limit described below, and a switch that turns it off. Before it is turned on, two things must be shown: that calls are refused at zero balance, also when several run at once, and that the evals cover the purpose.
5. When it is off, over its limit, slow or failing, the page offers the empty form. It shares no key with the sponsor. It does share the rate limit, so somebody who types too many requests also has to wait before signing.
6. The page says before sending that the text goes to DeepSeek and asks for no private details. The message, the names and the answer are not stored or logged by us. ADR 0015's receipts exist only in the local demo.

### The sponsor: one public endpoint with a funded key

The sponsor pays network fees, and gives a new demo sender its start: test USDC, and the SOL for its accounts and rent reserve, which the fee payer must not pay (ADR 0016).

It signs a transaction only if all of these hold, judged on the bytes it signs:

1. Its key is the fee payer and appears in **no** instruction, not even as a read-only account. Otherwise a visitor could name it as the funder or the sender.
2. Every instruction is on a short list: the ones of our program that the app uses, at most one compute-unit limit and one price below fixed caps, and the idempotent creation of a token account for the demo's own mint, paid by the role that signs. No other token or system instruction, no program-pause or config instruction, no address lookup table, no unknown version and no bytes left over.
3. Every other required signature is present and verified, and simulating the transaction succeeds.

**The sponsor signs and never sends.** The browser stores the message with the role's signature before it asks. It gets the full bytes back, stores them, and only then sends them. If the answer is lost it asks again with the same message, and Ed25519 gives the same signature. So a lost answer never leads to a second `fund` or `withdraw` (ADR 0017).

**When the sponsor has no SOL,** the sender's own key pays the fee for taking money back, demo keys included (FR-17). The gift leaves the sender enough SOL for that, including the rent of a closed token account. The page offers this only for a withdrawal.

The starting gift is built by the server alone: fixed amounts, one per address, checked on chain. It opens the sender's token account in the way that fails when the account exists, so of two gifts asked for at once only one lands. The browser sends it, like everything else. Addresses are free, so that check stops accidents and not attackers. What limits an attacker:

- one rate limit per IP address, counted together for signing, the gift and typed requests. The server keeps no state, so the host's firewall enforces it, and the free plan allows one such rule per project. It slows an attacker and is not a guarantee;
- **the key itself holds at most about 0.5 SOL,** refilled by hand. Losing all of it stops the demo and harms nobody. The page then says the demo is out of fuel. Each new sender uses some of it for account rent, so it has to be watched.

The key is made for this purpose. It is not the deployer and holds no role in the program. A second key mints the demo's token. The server checks the genesis hash and refuses to start on any cluster but devnet.

### Reading

- Every open device asks again every few seconds while it is visible, so one device sees what another did. Answers may be cached for about two seconds per allowance. Reading and landing have no rate limit of their own: they spend nothing, and the host's quota bounds them. Expiry checks are never answered from a cache.
- The hosted views read the chain through a server function that hides the RPC key. It takes an allowance address and returns that allowance with its vault balance, rent reserve, routes and who owns the token account they pay, claims, queued change and events, the program's pause state, and the chain's clock. Countdowns use that clock and not the browser's.
- A second function serves landing (ADR 0017): a recent blockhash, sending bytes that carry the sponsor's signature or are for our program only, and the expiry check. For a withdrawal that the sender pays for, it also accepts the idempotent creation of the withdrawal wallet's token account. All of it goes to one node that keeps history. Neither function is a general RPC proxy.
- Everything it returns is public anyway: on chain, anyone can read any allowance. So the hosted demo has no per-role access, and the page does not pretend otherwise.
- In the browser TanStack DB holds the rows. The local demo reads the ledger's side from our own server.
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

## Addendum 2026-12-27: choices from the design review

The review and the flows are in [docs/design](../design/REVIEW.md).

- A demo month lasts 10 minutes, so a request cannot outlive its month by much.
- Only the sender can ask in plain words. The family member uses the form.
- The app has no form to change the withdrawal wallet. The warning about such a change stays, because the program allows it.
- An expired request, or one from before a rule change, blocks the next one until it is closed (`expire_claim` or `cancel_claim`). The app closes it in the same transaction as the next request, so the sponsor accepts both together. The form counts the closed request's amount as free again if it belongs to the current month.
- Nobody can top up the rent reserve from the app: the sponsor refuses plain transfers. Closing a request returns its rent, so the reserve rarely runs out.
- Electric is dropped from the local demo (ADR 0022).

## Consequences

- **If the server is taken over,** it can spend the sponsor's SOL, mint test USDC and show false data. It can also serve a page that misuses the browser's keys, or copies the ones in links, as any web app can. With a wallet of their own, the sender sees what they sign, but not what the other two keys sign.
- Somebody can use up the DeepSeek balance. Then typed requests stop and the form remains. Somebody can also use up the host's free quota, which all our functions share. Then the whole demo stops.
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

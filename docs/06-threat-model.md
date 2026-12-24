# 06 — Threat model

> Status: draft. Written before code; every mitigation points at an invariant (05) or an ADR.

| Threat | Asset at risk | Impact | Mitigation | Invariant / ADR |
|---|---|---|---|---|
| Family member's device phished | that member's allowance | up to one period's cap | caps, guardian above threshold, sender can pause | I2, I4 |
| Guardian key compromised | large claims | approvals for over-threshold claims | guardian alone can't release; needs a valid claim within caps | I2, I4 |
| Sender key lost | whole treasury | funds stuck | Squads multi-signer recovery `[ ]` | ADR |
| Over-claim via repeated requests | treasury | drain beyond cap | per-period accounting, idempotent claim ids | I2, I3 |
| Replay of an approved claim | treasury | double release | claim id consumed on release | I3 |
| Our server taken over | vault, INR payout | payouts delayed, or paid at a rate the family did not agree to | the program accepts no key of ours; the partner checks payee and amount against the claim itself. The rate check stays our server's | I1, I14 |
| Partner's attester key stolen | approved claims | captured early, skipping the rate check | exact amount, partner's own registered account only; sender disables the route at once | I14, ADR 0016 |
| Stranger makes an allowance that names the real partner's key but their own account or a worthless mint | the partner's INR | partner pays INR and receives nothing | partner checks program, mint and destination against its own configuration; indexer checks too | I14, ADR 0016 |
| Partner captures and never pays INR | one claim's amount | USDC with the partner, family unpaid | claim stays visibly unconfirmed; reconciliation reports it. The loss itself is not prevented | ADR 0016 |
| Bug in our program | everything in the vault | theft or stuck funds | attack tests, named upgrade multisig, level-2 pause, withdrawal never paused | I11, ADR 0016 |
| Upgrade authority misused | everything in the vault | rules replaced | named multisig; stays a trusted party | ADR 0008 |
| SOL sent to a future claim address | family | claims cannot be created | creation accepts an address that already holds SOL | ADR 0016 |
| Stolen sender key replaces the guardian | vault | protection gone after 7 days | long delay, change visible to all; only the sender can cancel it | I5, ADR 0016 |
| Relayer fee drain (Kora) | relayer SOL | sponsor pays for spam or account creation | instruction allowlist, rate limits | I6 |
| Over-broad approval shown in wallet ("approve any amount") | sender's trust | sender approves more than intended | scoped delegation; see SF subscriptions #264 | ADR |
| Rule change front-running a claim | family / sender | rules changed mid-period | a claim carries its rules version; a changed version makes it unusable, never re-priced | I5 |
| Clock / period boundary edge cases | treasury | double cap across boundary | single period function, tests at boundaries | I2 |
| Personal data leak | family privacy | identity linked on-chain | no PII on-chain | I8 |
| Owner pressured by a scammer (scenario B) | owner's savings | large payment to a scammer | new-payee delay, guardian above threshold, alerts | ADR (B) |
| Owner coerced to remove the guardian (B) | owner's savings | protections switched off | rule-change timelock + guardian alert | I5, ADR (B) |
| Guardian is the abuser (B) | owner's savings / autonomy | theft or permanent veto | guardian can't move funds or edit payees; veto expires after a longer delay | I11, ADR (B) |
| Payout mock trusted too much | INR leg | fake "paid" status | payout status is off-chain and labelled as such | I7 |
| Instructions hidden in a message or memo | sender's funds | payout the parent did not mean | closed answer set, amount never from the model, gate in code | L7, L8, ADR 0015 |
| Model picks the wrong family member | sender's funds | money to the wrong relative | recipient from a fixed list, name check (L12), first-payout and limit approvals; not removed if the message names the wrong person | ADR 0015 |
| Double submit, double approve or two requests at once | sender's funds | paid twice | unique request id, claim id fixed per proposal, lock per sender | L9, ADR 0015 |
| Old approval used after facts changed | sender's funds | payout past the cap or under an old policy | gate re-run, approval bound to policy hash, 24 h expiry | L11 |
| Request and names sent to the model provider (DeepSeek) | family privacy | personal data leaves our system | only ids, first names and aliases are added to the message; invented family in the demo; free text stays a known risk | ADR 0015 |
| Unprotected request endpoint (slice 2b) | funds, API spend | strangers create payouts or burn the key | local machine only, Host and Origin checks, no public hosting; login before any hosted version | ADR 0015 |

`[YOU: add threats you see; mark which ones v1 accepts as known risks]`

# 0017 — Transaction landing

- **Status:** accepted
- **Date:** 2026-12-25
- **Requirement:** FR-30

## Context

A transaction we sent can land, fail on chain, or disappear. An RPC timeout tells us nothing about which of the three happened. If we then sign a new transaction with a fresh blockhash while the old one can still land, both can land. The program stops the worst cases (a claim is captured once, claim numbers only go up), but `fund` and `withdraw` have no such protection: signed twice, they move money twice.

## Decision

1. **Record before sending.** The caller stores the signature, the signed bytes and the last valid block height before the first broadcast. If the record cannot be stored, nothing is sent.
2. **Rebroadcast the same bytes.** While the blockhash is valid, the same signed transaction is sent again every two seconds. The landing code holds no signer, so it cannot sign again. We ask the RPC node for no retries of its own (`maxRetries: 0`).
3. **Money counts at `finalized`.** A transaction seen at a lower commitment is still pending.
4. **Five outcomes:**

| Outcome | Meaning | May the caller sign a new one? |
|---|---|---|
| `landed` | finalized without an error | no, it is done |
| `failed` | finalized with an error, decoded to the program's error where possible | yes, after fixing the cause |
| `rejected` | the node refused the very first send, so nothing was broadcast | yes, after fixing the cause |
| `expired` | it can never land | yes |
| `unknown` | we stopped watching or the RPC did not answer | **no**, resume with the stored record |

5. **What proves `expired`.** The block height at `finalized` commitment is above the last valid block height, and a status lookup made after that, with history search on and answered from a slot at least as new, finds nothing. Asking in the other order, or at a lower commitment, could miss a transaction in one of the last valid blocks.
6. **A refused simulation is not proof.** On the very first send, the node's simulation error is reported as `rejected`. On any later send or a resume, the transaction may already be on its way, so the same error changes nothing and we keep watching.
7. **Fees.** The compute limit comes from a simulation plus a margin. The price per unit comes from recent fees on the accounts the transaction writes, within a cap the caller sets on the total priority fee. Both are fixed before signing, so a stuck transaction is not bumped: it lands or expires, usually within about a minute.
8. **No durable nonces.** A durable-nonce transaction has no expiry, so an unanswered one could never be called dead, only cancelled by advancing the nonce with another transaction. We sign and send at once, so we do not need the longer life. Look at this again if a signature has to be collected offline.

## Consequences

- A caller can always tell "try again" from "wait", and a crash between signing and landing is recovered from the stored record.
- During congestion a transaction may expire instead of paying more. The caller then signs a new one with a higher fee.
- One RPC node is trusted for statuses. A lying or badly lagging node could make us call a landed transaction expired. The program's own checks still hold for claims. For `fund` and `withdraw`, compare the balance before signing again.

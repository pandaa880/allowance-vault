# 0017 — Transaction landing

- **Status:** accepted
- **Date:** 2026-12-25
- **Requirement:** FR-30

## Context

A transaction we sent can land, fail on chain, or disappear. An RPC timeout tells us nothing about which of the three happened. If we then sign a new transaction with a fresh blockhash while the old one can still land, both can land. The program stops the worst cases (a claim is captured once, claim numbers only go up), but `fund` and `withdraw` have no such protection: signed twice, they move money twice.

## Decision

1. **Record before sending.** The signature, the signed bytes, the last valid block height and the slot the blockhash was read at are stored before the first broadcast. If storing fails, nothing is sent, but the record may still be there because only the answer was lost. The caller then lands the **same** transaction again and does not sign a new one. If a record already exists, its stored height and slot are used.
2. **Rebroadcast the same bytes.** While the blockhash is valid, the same signed transaction is sent again every two seconds. The landing code holds no signer, so it cannot sign again. We ask the RPC node for no retries of its own (`maxRetries: 0`).
3. **Money counts at `finalized`.** A transaction seen at a lower commitment is still pending.
4. **Five outcomes:**

| Outcome    | Meaning                                                                                          | May the caller sign a new one?        |
| ---------- | ------------------------------------------------------------------------------------------------ | ------------------------------------- |
| `landed`   | finalized without an error                                                                       | no, it is done                        |
| `failed`   | finalized with an error, decoded to the program's error where possible                           | yes, after fixing the cause           |
| `rejected` | the node refused the very first send, and the record was closed before anyone else could send it | yes, after fixing the cause           |
| `expired`  | it can never land                                                                                | yes                                   |
| `unknown`  | we stopped watching, the RPC did not answer, or its history no longer reaches back far enough    | **no**, resume with the stored record |

5. **What proves `expired`.** Three answers, asked in this order:
   1. The block height at `finalized` commitment is above the last valid block height.
   2. A status lookup with history search, answered from a slot at least as new, finds nothing.
   3. The node's oldest available block is not newer than the slot the blockhash was read at.

   Asking in another order, or at a lower commitment, could miss a transaction in one of the last valid blocks. Without the third answer, a node that has pruned its history would make an old, landed transaction look expired. In that case the outcome is `unknown`, and another node has to be asked.

6. **A refusal closes the record.** A refused transaction was not broadcast, but it is signed and still valid. If a recovery run sent it after the caller had signed a replacement, both could land. So a record is taken by one side only, with an atomic step in the store:
   - `land` returns `rejected` only after it has closed the record. If it cannot close it, it keeps watching.
   - `resume` first marks the record as resumed. A closed record is never sent. Once a record is marked, it can no longer be closed.
   - A refusal on any later send, or after a resume, changes nothing: the transaction may already be on its way.
7. **Fees.** The compute limit comes from a simulation plus a margin. The price per unit comes from recent fees on the accounts the transaction writes, within a cap the caller sets on the total priority fee. Both are fixed before signing, so a stuck transaction is not bumped: it lands or expires, usually within about a minute.
8. **No durable nonces.** A durable-nonce transaction has no expiry, so an unanswered one could never be called dead, only cancelled by advancing the nonce with another transaction. We sign and send at once, so we do not need the longer life. Look at this again if a signature has to be collected offline.

## Consequences

- A caller can always tell "try again" from "wait", and a crash between signing and landing is recovered from the stored record.
- During congestion a transaction may expire instead of paying more. The caller then signs a new one with a higher fee.
- One RPC node is trusted, and it must be one node: behind a load balancer, the three answers could come from different ones. It must also keep transaction history (`--enable-rpc-transaction-history` on Agave, off by default). Without it, a node forgets a landed transaction within minutes and still answers "not found". The RPC has no call that reveals this setting, so whoever connects a real node checks at startup that it can find an old finalized transaction. A node that lies, or whose history has a hole in the middle, could make us call a landed transaction expired. The program's own checks still hold for claims. For `fund` and `withdraw`, compare the balance before signing again.

// The only file that knows kit's RPC: it narrows a full node client to the calls landing uses.
import {
  isSolanaError,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__TRANSACTION_ERROR__ALREADY_PROCESSED,
  type GetEpochInfoApi,
  type GetFirstAvailableBlockApi,
  type GetLatestBlockhashApi,
  type GetRecentPrioritizationFeesApi,
  type GetSignatureStatusesApi,
  type Rpc,
  type SendTransactionApi,
  type SimulateTransactionApi,
} from '@solana/kit';
import { z } from 'zod';
import type { LandingRpc, PrepareRpc, SendResult } from './ports.js';

export type ClusterApi = GetEpochInfoApi &
  GetFirstAvailableBlockApi &
  GetLatestBlockhashApi &
  GetRecentPrioritizationFeesApi &
  GetSignatureStatusesApi &
  SendTransactionApi &
  SimulateTransactionApi;

export interface ClusterRpcOptions {
  /** A call that takes longer counts as no answer. */
  readonly requestTimeoutMs: number;
}

const count = z.bigint().nonnegative();
// kit does not check answers. A missing field must count as no answer, never as proof.
const heightSchema = z.object({ absoluteSlot: count, blockHeight: count });
const lookupSchema = z.object({
  context: z.object({ slot: count }),
  value: z.tuple([
    z
      .object({
        slot: count,
        confirmationStatus: z.enum(['processed', 'confirmed', 'finalized']).nullable(),
        err: z.unknown().refine((err) => err !== undefined, 'a status without `err`'),
      })
      .nullable(),
  ]),
});

const DEFAULT_OPTIONS: ClusterRpcOptions = { requestTimeoutMs: 10_000 };

function refusal(error: unknown): SendResult {
  if (
    !isSolanaError(error, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE)
  ) {
    throw error;
  }
  const alreadyProcessed = isSolanaError(
    error.cause,
    SOLANA_ERROR__TRANSACTION_ERROR__ALREADY_PROCESSED,
  );
  return { kind: 'refused', error: error.cause, alreadyProcessed };
}

/**
 * `rpc` must reach one node, not a load balancer: `expired` rests on three answers that are only
 * true together if the same node gave them. The node must also keep transaction history
 * (`--enable-rpc-transaction-history`): without it, it forgets a landed transaction within minutes
 * and still answers `null` (ADR 0017).
 */
export function createClusterRpc(
  rpc: Rpc<ClusterApi>,
  options: ClusterRpcOptions = DEFAULT_OPTIONS,
): LandingRpc & PrepareRpc {
  const limited = (signal?: AbortSignal) => {
    const timeout = AbortSignal.timeout(options.requestTimeoutMs);
    return { abortSignal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]) };
  };

  return {
    async sendTransaction(wire, signal) {
      const request = rpc.sendTransaction(wire, {
        encoding: 'base64',
        maxRetries: 0n,
        // The blockhash is fetched at `confirmed`; the default, `finalized`, may not know it yet.
        preflightCommitment: 'confirmed',
      });
      try {
        await request.send(limited(signal));
      } catch (error) {
        return refusal(error);
      }
      return { kind: 'sent' };
    },

    async getSignatureStatus(signature, { searchHistory }, signal) {
      const answer = await rpc
        .getSignatureStatuses([signature], { searchTransactionHistory: searchHistory })
        .send(limited(signal));
      // Only an explicit `null` says the node has not seen it.
      const {
        context,
        value: [found],
      } = lookupSchema.parse(answer);
      const status = found && {
        slot: found.slot,
        confirmationStatus: found.confirmationStatus,
        error: found.err,
      };
      return { contextSlot: context.slot, status };
    },

    async getFinalizedHeight(signal) {
      // One answer holds both, so the height is known to be that of the slot.
      const answer = await rpc.getEpochInfo({ commitment: 'finalized' }).send(limited(signal));
      const { absoluteSlot, blockHeight } = heightSchema.parse(answer);
      return { slot: absoluteSlot, blockHeight };
    },

    async getFirstAvailableBlock(signal) {
      return count.parse(await rpc.getFirstAvailableBlock().send(limited(signal)));
    },

    async simulate(wire, signal) {
      const { value } = await rpc
        .simulateTransaction(wire, {
          encoding: 'base64',
          commitment: 'confirmed',
          replaceRecentBlockhash: true,
          sigVerify: false,
        })
        .send(limited(signal));
      return { unitsConsumed: value.unitsConsumed, error: value.err, logs: value.logs ?? [] };
    },

    async getRecentPriorityFees(accounts, signal) {
      const fees = await rpc.getRecentPrioritizationFees(accounts).send(limited(signal));
      return fees.map((fee) => BigInt(fee.prioritizationFee));
    },

    async getLatestBlockhash(signal) {
      const { context, value } = await rpc
        .getLatestBlockhash({ commitment: 'confirmed' })
        .send(limited(signal));
      return { ...value, contextSlot: context.slot };
    },
  };
}

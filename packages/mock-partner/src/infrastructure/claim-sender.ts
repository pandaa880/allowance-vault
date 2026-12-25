// One instruction to a finalized answer, through `prepare` and `land` (ADR 0017).
import {
  land,
  prepare,
  type Clock,
  type LandingLimits,
  type LandingRpc,
  type PrepareRpc,
  type RecordStore,
  type TransactionFailure,
} from '@allowance-vault/client';
import {
  addSignersToTransactionMessage,
  signTransactionMessageWithSigners,
  type TransactionSigner,
} from '@solana/kit';
import type { ClaimSender } from '../application/ports.js';

export interface ClaimSenderConfig {
  readonly rpc: LandingRpc & PrepareRpc;
  readonly records: RecordStore;
  readonly clock: Clock;
  readonly feePayer: TransactionSigner;
  readonly maxPriorityFeeLamports: bigint;
  readonly limits?: LandingLimits | undefined;
}

const describe = (failure: TransactionFailure): string =>
  failure.kind === 'program' ? failure.name : failure.detail;

export function createClaimSender(config: ClaimSenderConfig): ClaimSender {
  const { rpc, records, clock, feePayer, maxPriorityFeeLamports, limits } = config;
  return {
    async send(instruction, signal) {
      const prepared = await prepare({
        rpc,
        feePayer: feePayer.address,
        instructions: [instruction],
        maxPriorityFeeLamports,
        ...(signal ? { signal } : {}),
      });
      if (!prepared.ok) return { landed: false, reason: describe(prepared.failure) };
      const transaction = await signTransactionMessageWithSigners(
        addSignersToTransactionMessage([feePayer], prepared.message),
      );
      const signed = { transaction, blockhashSlot: prepared.blockhashSlot };
      const outcome = await land(signed, records, rpc, clock, signal, limits);
      if (outcome.outcome === 'landed') return { landed: true, slot: outcome.slot };
      return {
        landed: false,
        reason: 'failure' in outcome ? describe(outcome.failure) : outcome.outcome,
      };
    },
  };
}

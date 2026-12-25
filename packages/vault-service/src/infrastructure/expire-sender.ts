// `expire_claim` through `prepare` and `land` (ADR 0017). The key pays fees and nothing else: the
// instruction needs no role's signature.
import * as vault from '@allowance-vault/client';
import { InMemoryRecordStore } from '@allowance-vault/client/testing';
import {
  addSignersToTransactionMessage,
  signTransactionMessageWithSigners,
  type TransactionSigner,
} from '@solana/kit';
import { ExpireRefusedError } from '../application/errors.js';
import type { ExpireAnswer, ExpirerDeps } from '../application/expirer.js';

const MAX_PRIORITY_FEE_LAMPORTS = 10_000n;

export interface ExpireSenderConfig {
  readonly rpc: vault.LandingRpc & vault.PrepareRpc;
  readonly feePayer: TransactionSigner;
  readonly clock?: vault.Clock;
  readonly limits?: vault.LandingLimits;
}

/** The program's two "not an error" answers; any other failure is one. */
function answerTo(failure: vault.TransactionFailure): ExpireAnswer {
  if (failure.kind !== 'program') throw new ExpireRefusedError('not an error of the program');
  if (failure.name === 'ClaimNotExpired') return 'too_early';
  if (failure.name === 'WrongClaimState') return 'already_ended';
  throw new ExpireRefusedError(failure.name);
}

export function createExpireSender(config: ExpireSenderConfig): ExpirerDeps['expire'] {
  const { rpc, feePayer, clock = vault.systemClock, limits } = config;
  // A lost record costs a fee: the program accepts the instruction once.
  const records = new InMemoryRecordStore();
  return async ({ allowance, address }, signal) => {
    const instruction = vault.getExpireClaimInstruction({
      allowance,
      claim: address,
      eventAuthority: await vault.findEventAuthorityAddress(),
      program: vault.ALLOWANCE_VAULT_PROGRAM_ADDRESS,
    });
    const prepared = await vault.prepare({
      rpc,
      feePayer: feePayer.address,
      instructions: [instruction],
      maxPriorityFeeLamports: MAX_PRIORITY_FEE_LAMPORTS,
      ...(signal ? { signal } : {}),
    });
    if (!prepared.ok) return answerTo(prepared.failure);
    const transaction = await signTransactionMessageWithSigners(
      addSignersToTransactionMessage([feePayer], prepared.message),
    );
    const signed = { transaction, blockhashSlot: prepared.blockhashSlot };
    const outcome = await vault.land(signed, records, rpc, clock, signal, limits);
    if (outcome.outcome === 'landed') return 'expired';
    if ('failure' in outcome) return answerTo(outcome.failure);
    const why = outcome.outcome === 'unknown' ? outcome.reason : outcome.outcome;
    throw new ExpireRefusedError(`it did not land, ${why}`);
  };
}

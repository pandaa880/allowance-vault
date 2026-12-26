// Builds and signs the gift. Like the co-signature it is returned and never sent from here.
import { findTokenAccountAddress, prepare, type PrepareRpc } from '@allowance-vault/client';
import {
  addSignersToTransactionMessage,
  getTransactionEncoder,
  isOffCurveAddress,
  signTransactionMessageWithSigners,
  type Address,
  type KeyPairSigner,
  type ReadonlyUint8Array,
} from '@solana/kit';

import { giftInstructions } from '../domain/gift.js';
import { sponsorLimits, type SponsorLimits } from '../domain/limits.js';

/** Rejects when the node gives no answer. */
export type AccountExists = (account: Address, signal?: AbortSignal) => Promise<boolean>;

export interface GiveInput {
  readonly sponsor: KeyPairSigner;
  readonly mintAuthority: KeyPairSigner;
  readonly mint: Address;
  readonly limits: SponsorLimits;
  readonly rpc: PrepareRpc;
  readonly accountExists: AccountExists;
}

export type GiveResult =
  | {
      readonly ok: true;
      readonly wire: ReadonlyUint8Array;
      /** What landing needs to know about the bytes (ADR 0017). */
      readonly lastValidBlockHeight: bigint;
      readonly blockhashSlot: bigint;
    }
  | { readonly ok: false; readonly reason: 'not_a_wallet' | 'already_given' | 'would_fail' };

/** After a lost answer the visitor may ask again: two gifts are then signed, and one can land. */
export async function give(
  { sponsor, mintAuthority, mint, limits, rpc, accountExists }: GiveInput,
  receiver: Address,
  signal?: AbortSignal,
): Promise<GiveResult> {
  // Checked here too, because this is where the money leaves.
  const { gift, maxPriorityFeeLamports } = sponsorLimits.parse(limits);
  const isOurs = [sponsor.address, mintAuthority.address, mint].includes(receiver);
  // Nobody holds a key for an address off the curve, so a gift there would be lost.
  if (isOurs || isOffCurveAddress(receiver)) return { ok: false, reason: 'not_a_wallet' };
  const tokenAccount = await findTokenAccountAddress(receiver, mint);
  if (await accountExists(tokenAccount, signal)) return { ok: false, reason: 'already_given' };

  const prepared = await prepare({
    rpc,
    feePayer: sponsor.address,
    instructions: giftInstructions({
      sponsor: sponsor.address,
      mintAuthority: mintAuthority.address,
      mint,
      receiver,
      tokenAccount,
      lamports: gift.lamports,
      tokens: gift.tokens,
    }),
    maxPriorityFeeLamports,
    ...(signal && { signal }),
  });
  if (!prepared.ok) return { ok: false, reason: 'would_fail' };
  const { message, blockhashSlot } = prepared;
  const signed = await signTransactionMessageWithSigners(
    addSignersToTransactionMessage([sponsor, mintAuthority], message),
  );
  return {
    ok: true,
    wire: getTransactionEncoder().encode(signed),
    lastValidBlockHeight: message.lifetimeConstraint.lastValidBlockHeight,
    blockhashSlot,
  };
}

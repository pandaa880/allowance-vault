// Adds the sponsor's signature. It never sends: the browser stores the bytes first (ADR 0020).
import {
  getPublicKeyFromAddress,
  getTransactionEncoder,
  partiallySignTransaction,
  verifySignature,
  type KeyPairSigner,
  type ReadonlyUint8Array,
} from '@solana/kit';

import { judge, type Refusal, type SponsorRules } from '../domain/judge.js';
import type { ReadTransaction } from '../domain/read-transaction.js';

/**
 * Runs the transaction without sending it, on exactly these bytes: the sponsor has not signed yet,
 * so the node must skip the signatures, and it must not replace the blockhash. Rejects when the
 * node gives no answer.
 */
export type Simulate = (wire: ReadonlyUint8Array, signal?: AbortSignal) => Promise<boolean>;

export interface CoSignInput {
  readonly sponsor: KeyPairSigner;
  readonly rules: Omit<SponsorRules, 'sponsor'>;
  readonly simulate: Simulate;
}

export type CoSignResult =
  | { readonly ok: true; readonly wire: ReadonlyUint8Array }
  | { readonly ok: false; readonly reason: Refusal | 'not_signed' | 'would_fail' };

async function othersHaveSigned({ transaction, signers }: ReadTransaction): Promise<boolean> {
  const checks = signers.slice(1).map(async (signer) => {
    const signature = transaction.signatures[signer];
    if (!signature) return false;
    try {
      const key = await getPublicKeyFromAddress(signer);
      return await verifySignature(key, signature, transaction.messageBytes);
    } catch {
      // Not every address is a public key.
      return false;
    }
  });
  return (await Promise.all(checks)).every(Boolean);
}

/** The same message always gets the same signature, so asking again after a lost answer is safe. */
export async function coSign(
  { sponsor, rules, simulate }: CoSignInput,
  wire: ReadonlyUint8Array,
  signal?: AbortSignal,
): Promise<CoSignResult> {
  const verdict = judge(wire, { ...rules, sponsor: sponsor.address });
  if (!verdict.ok) return verdict;
  if (!(await othersHaveSigned(verdict.read))) return { ok: false, reason: 'not_signed' };
  if (!(await simulate(wire, signal))) return { ok: false, reason: 'would_fail' };
  const signed = await partiallySignTransaction([sponsor.keyPair], verdict.read.transaction);
  return { ok: true, wire: getTransactionEncoder().encode(signed) };
}

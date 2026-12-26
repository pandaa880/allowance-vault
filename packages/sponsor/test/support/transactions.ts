import {
  getComputeUnitLimitInstruction,
  getComputeUnitPriceInstruction,
} from '@allowance-vault/client';
import {
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  getTransactionEncoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
  type KeyPairSigner,
} from '@solana/kit';

export const budget = (units = 200_000, microLamports = 1_000n): [Instruction, Instruction] => [
  getComputeUnitLimitInstruction(units),
  getComputeUnitPriceInstruction(microLamports),
];

export const compiled = (feePayer: Address, instructions: ReadonlyArray<Instruction>) =>
  pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: blockhash('4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM'),
          lastValidBlockHeight: 100n,
        },
        m,
      ),
    (m) => appendTransactionMessageInstructions(instructions, m),
    compileTransaction,
  );

/** What a browser sends: everybody but the sponsor has signed. */
export async function wire(
  feePayer: Address,
  instructions: ReadonlyArray<Instruction>,
  signers: ReadonlyArray<KeyPairSigner> = [],
): Promise<Uint8Array> {
  const pairs = signers.map((signer) => signer.keyPair);
  const signed = await partiallySignTransaction(pairs, compiled(feePayer, instructions));
  return new Uint8Array(getTransactionEncoder().encode(signed));
}

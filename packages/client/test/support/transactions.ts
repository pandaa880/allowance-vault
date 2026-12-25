import {
  appendTransactionMessageInstructions,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  blockhash,
  type Instruction,
} from '@solana/kit';
import { getComputeUnitLimitInstruction } from '../../src/landing/compute-budget.js';
import { ALLOWANCE_VAULT_PROGRAM_ADDRESS } from '../../src/generated/index.js';

export const LAST_VALID = 100n;
/** The slot the blockhash was read at. */
export const BLOCKHASH_SLOT = 900n;

/** A really signed transaction; its second instruction is addressed to the vault program. */
export async function signedTransaction(
  instructions: ReadonlyArray<Instruction> = [
    getComputeUnitLimitInstruction(200_000),
    { programAddress: ALLOWANCE_VAULT_PROGRAM_ADDRESS },
  ],
) {
  const feePayer = await generateKeyPairSigner();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(feePayer, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: blockhash('4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM'),
          lastValidBlockHeight: LAST_VALID,
        },
        m,
      ),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const transaction = await signTransactionMessageWithSigners(message);
  return {
    transaction,
    /** What `land` takes. */
    landing: { transaction, blockhashSlot: BLOCKHASH_SLOT },
    signature: getSignatureFromTransaction(transaction),
    wire: getBase64EncodedWireTransaction(transaction),
  };
}

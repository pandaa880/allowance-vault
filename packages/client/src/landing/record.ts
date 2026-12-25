// The bytes are the truth: the signature and the programs are read from them, never taken on trust.
import {
  assertIsFullySignedTransaction,
  assertIsTransactionWithBlockhashLifetime,
  getBase64Encoder,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  isSignature,
  type Address,
  type Base64EncodedWireTransaction,
  type Signature,
  type Transaction,
  type TransactionWithLifetime,
} from '@solana/kit';
import { z } from 'zod';
import type { LandingRecord } from './ports.js';

/** What `signTransactionMessageWithSigners` returns. It must have a blockhash, not a nonce. */
export type SignedTransaction = Transaction & TransactionWithLifetime;

/** A stored record that is not the record of its own bytes. */
export class RecordMismatchError extends Error {
  override readonly name = 'RecordMismatchError';
}

const recordSchema = z.object({
  signature: z.custom<Signature>((value) => typeof value === 'string' && isSignature(value)),
  wireTransaction: z.custom<Base64EncodedWireTransaction>(
    (value) => typeof value === 'string' && z.base64().min(1).safeParse(value).success,
  ),
  lastValidBlockHeight: z.bigint().nonnegative(),
});

const decodeWire = (wire: Base64EncodedWireTransaction) =>
  getTransactionDecoder().decode(getBase64Encoder().encode(wire));

export function toRecord(transaction: SignedTransaction): LandingRecord {
  assertIsFullySignedTransaction(transaction);
  // A durable nonce never expires, so it could never be called dead (ADR 0017).
  assertIsTransactionWithBlockhashLifetime(transaction);
  return {
    signature: getSignatureFromTransaction(transaction),
    wireTransaction: getBase64EncodedWireTransaction(transaction),
    lastValidBlockHeight: transaction.lifetimeConstraint.lastValidBlockHeight,
  };
}

/** Parses a record read back from storage and checks that it belongs to its transaction. */
export function checkRecord(stored: unknown): LandingRecord {
  const record = recordSchema.parse(stored);
  const signature = getSignatureFromTransaction(decodeWire(record.wireTransaction));
  if (signature !== record.signature) {
    throw new RecordMismatchError(
      `the record of ${record.signature} does not belong to its bytes, signed as ${signature}`,
    );
  }
  return record;
}

/** The program each instruction calls, in order. */
export function instructionPrograms(wire: Base64EncodedWireTransaction): Address[] {
  const message = getCompiledTransactionMessageDecoder().decode(decodeWire(wire).messageBytes);
  if (message.version === 1) throw new Error('version 1 transactions are not supported');
  return message.instructions.map((instruction) => {
    const program = message.staticAccounts[instruction.programAddressIndex];
    if (program === undefined) throw new Error('an instruction names a program that is not there');
    return program;
  });
}

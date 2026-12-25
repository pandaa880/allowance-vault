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

export interface SignedForLanding {
  readonly transaction: SignedTransaction;
  /** The `blockhashSlot` that `prepare` returned with the message. */
  readonly blockhashSlot: bigint;
}

/** A stored record that is not the record of its own bytes. */
export class RecordMismatchError extends Error {
  override readonly name = 'RecordMismatchError';
}

/** The transaction was refused and its record closed, so it must never be sent. */
export class RecordClosedError extends Error {
  override readonly name = 'RecordClosedError';
}

const recordSchema = z.object({
  signature: z.custom<Signature>((value) => typeof value === 'string' && isSignature(value)),
  wireTransaction: z.custom<Base64EncodedWireTransaction>(
    (value) => typeof value === 'string' && z.base64().min(1).safeParse(value).success,
  ),
  lastValidBlockHeight: z.bigint().nonnegative(),
  blockhashSlot: z.bigint().nonnegative(),
});

/** Reads the bytes, refusing those that could not be landed. */
function readWire(wire: Base64EncodedWireTransaction) {
  const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
  const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  if (message.version === 1) throw new Error('version 1 messages are not supported');
  assertIsFullySignedTransaction(transaction);
  const programs: Address[] = message.instructions.map((instruction) => {
    const program = message.staticAccounts[instruction.programAddressIndex];
    if (program === undefined) throw new Error('an instruction names a program that is not there');
    return program;
  });
  const signature = getSignatureFromTransaction(transaction);
  return { signature, programs, blockhash: message.lifetimeToken };
}

export function toRecord({ transaction, blockhashSlot }: SignedForLanding): LandingRecord {
  assertIsFullySignedTransaction(transaction);
  // A durable nonce never expires, so it could never be called dead (ADR 0017).
  assertIsTransactionWithBlockhashLifetime(transaction);
  const wireTransaction = getBase64EncodedWireTransaction(transaction);
  const { signature, blockhash } = readWire(wireTransaction);
  // The last valid height belongs to the lifetime's blockhash, so that must be the signed one.
  if (blockhash !== transaction.lifetimeConstraint.blockhash) {
    throw new Error('the lifetime names another blockhash than the message');
  }
  const { lastValidBlockHeight } = transaction.lifetimeConstraint;
  return recordSchema.parse({ signature, wireTransaction, lastValidBlockHeight, blockhashSlot });
}

/** Parses a record read back from storage and checks that it belongs to its transaction. */
export function checkRecord(stored: unknown): LandingRecord {
  const record = recordSchema.parse(stored);
  const { signature } = readWire(record.wireTransaction);
  if (signature !== record.signature) {
    throw new RecordMismatchError(
      `the record of ${record.signature} does not belong to its bytes, signed as ${signature}`,
    );
  }
  return record;
}

/** The program each instruction calls, in order. */
export const instructionPrograms = (wire: Base64EncodedWireTransaction): Address[] =>
  readWire(wire).programs;

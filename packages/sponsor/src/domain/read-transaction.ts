// Turns untrusted bytes into something the rules can judge, or refuses them.
import {
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getTransactionDecoder,
  getTransactionEncoder,
  type Address,
  type ReadonlyUint8Array,
  type Transaction,
} from '@solana/kit';

export interface ReadInstruction {
  readonly program: Address;
  readonly accounts: ReadonlyArray<Address>;
  readonly data: ReadonlyUint8Array;
}

export interface ReadTransaction {
  readonly transaction: Transaction;
  readonly feePayer: Address;
  /** Every address that must sign, the fee payer first. */
  readonly signers: ReadonlyArray<Address>;
  readonly accounts: ReadonlyArray<Address>;
  readonly instructions: ReadonlyArray<ReadInstruction>;
}

const NO_DATA = new Uint8Array();
/** The most the network carries. */
const MOST_BYTES = 1232;

const sameBytes = (left: ReadonlyUint8Array, right: ReadonlyUint8Array): boolean =>
  left.length === right.length && left.every((byte, index) => byte === right[index]);

function at(accounts: ReadonlyArray<Address>, index: number): Address {
  const account = accounts[index];
  if (account === undefined) throw new Error('an instruction names an account that is not there');
  return account;
}

/**
 * Throws unless the bytes are exactly one version 0 transaction without lookup tables. Encoding
 * the result again must give the same bytes, so nothing is hidden behind the end or in a second
 * way to write a length.
 */
export function readTransaction(wire: ReadonlyUint8Array): ReadTransaction {
  if (wire.length > MOST_BYTES) throw new Error('the transaction is too large to send');
  const transaction = getTransactionDecoder().decode(wire);
  if (!sameBytes(getTransactionEncoder().encode(transaction), wire)) {
    throw new Error('the transaction is not written in the one normal way');
  }
  const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  if (message.version !== 0) throw new Error('only version 0 messages are read');
  if (message.addressTableLookups?.length) throw new Error('lookup tables hide accounts');
  if (
    !sameBytes(getCompiledTransactionMessageEncoder().encode(message), transaction.messageBytes)
  ) {
    throw new Error('the message is not written in the one normal way');
  }
  const accounts = message.staticAccounts;
  // Listed twice, one address would count as two signatures here and as one in the rules.
  if (new Set(accounts).size !== accounts.length) throw new Error('an account is listed twice');
  return {
    transaction,
    feePayer: at(accounts, 0),
    signers: accounts.slice(0, message.header.numSignerAccounts),
    accounts,
    instructions: message.instructions.map(({ programAddressIndex, accountIndices, data }) => ({
      program: at(accounts, programAddressIndex),
      accounts: (accountIndices ?? []).map((index) => at(accounts, index)),
      data: data ?? NO_DATA,
    })),
  };
}

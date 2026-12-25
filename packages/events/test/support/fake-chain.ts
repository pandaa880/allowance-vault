// A chain in memory: transactions with inner instructions, and accounts in the program's layout.
import * as vault from '@allowance-vault/client';
import type { Address, Signature } from '@solana/kit';
import { newAddress, newSignature } from './ids.js';

export const PROGRAM: Address = vault.ALLOWANCE_VAULT_PROGRAM_ADDRESS;

export interface FakeInstruction {
  readonly programId: Address;
  readonly data: Uint8Array;
}

export interface FakeTransaction {
  readonly signature: Signature;
  readonly slot: bigint;
  err: unknown;
  outer: FakeInstruction[];
  inner: { index: number; instructions: FakeInstruction[] }[];
  /** Addresses of these accounts are answered as loaded from a lookup table. */
  loaded: Address[];
  /** Every address it names, so the node can list it. */
  mentions: Address[];
}

export interface FakeAccount {
  owner: Address;
  data: Uint8Array;
}

export class FakeChain {
  slot = 1_000n;
  /** Puts what comes next in the slot of the last transaction. */
  sharesSlot = false;
  readonly transactions: FakeTransaction[] = [];
  readonly accounts = new Map<Address, FakeAccount>();

  /** One transaction; each group is the inner instructions of one outer instruction. */
  send(
    mentions: readonly Address[],
    groups: readonly (readonly FakeInstruction[])[],
    options: {
      outer?: FakeInstruction[];
      err?: unknown;
      loaded?: Address[];
      sameSlot?: boolean;
    } = {},
  ): FakeTransaction {
    if (!options.sameSlot && !this.sharesSlot) this.slot += 10n;
    const outer =
      options.outer ?? groups.map(() => ({ programId: PROGRAM, data: new Uint8Array([1]) }));
    const transaction: FakeTransaction = {
      signature: newSignature(),
      slot: this.slot,
      err: options.err ?? null,
      outer,
      inner: groups.map((instructions, index) => ({ index, instructions: [...instructions] })),
      loaded: options.loaded ?? [],
      mentions: [...mentions],
    };
    this.transactions.push(transaction);
    return transaction;
  }

  /** Time passes with nothing that names us. */
  advance(slots: bigint): void {
    this.slot += slots;
  }

  /** A finalized transaction of somebody else's, to look for when checking a node's history. */
  unrelated(): FakeTransaction {
    return this.send([newAddress()], [[]]);
  }
}

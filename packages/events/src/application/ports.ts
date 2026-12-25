import type { Address, Signature } from '@solana/kit';
import type { ChainEvent, ChainTransaction } from '../domain/chain-events.js';

/** Where a transaction is: the reader's cursor, and what it looks for to test a node. */
export interface Cursor {
  readonly signature: Signature;
  readonly slot: bigint;
}

/** A transaction as the node lists it. */
export interface ListedTransaction extends Cursor {
  readonly failed: boolean;
}

export interface RawAccount {
  readonly owner: Address;
  readonly data: Uint8Array;
}

export interface AccountsAnswer {
  /** The slot the node answered from. */
  readonly slot: bigint;
  /** In the order asked; `null` is the node saying there is no account. */
  readonly accounts: ReadonlyArray<RawAccount | null>;
}

export interface SignatureStatus {
  readonly contextSlot: bigint;
  readonly status: { readonly slot: bigint; readonly finalized: boolean } | null;
}

/**
 * Read only, finalized everywhere. A method that cannot give a well-formed answer throws: it never
 * turns that into an empty one.
 */
export interface ChainRpc {
  getGenesisHash(signal?: AbortSignal): Promise<string>;
  /** Newest first, older than `before`. */
  getSignatures(
    address: Address,
    page: { readonly before?: Signature | undefined; readonly limit: number },
    signal?: AbortSignal,
  ): Promise<ListedTransaction[]>;
  getTransaction(signature: Signature, signal?: AbortSignal): Promise<ChainTransaction | null>;
  getAccounts(
    addresses: ReadonlyArray<Address>,
    options: { readonly minContextSlot?: bigint | undefined },
    signal?: AbortSignal,
  ): Promise<AccountsAnswer>;
  getSignatureStatus(signature: Signature, signal?: AbortSignal): Promise<SignatureStatus>;
}

export interface TrackedAllowance {
  readonly address: Address;
  readonly cursor: Cursor | null;
  /** Set only by a sweep that found the events and the accounts to agree. */
  readonly trusted: boolean;
  /** When a sweep last did, in unix ms; distrust leaves it. */
  readonly matchedAt: number | null;
  /**
   * How long ago that was, and how long ago tracking started. The database clock of the same query
   * as `matchedAt` gives both, so never compare that with another clock.
   */
  readonly ageMs: number | null;
  readonly trackedAgeMs: number;
}

/** What the holder of an allowance's lock can do with it. */
export interface AllowanceSession {
  cursor(): Promise<Cursor | null>;
  events(): Promise<ChainEvent[]>;
  /**
   * Stores one transaction's events and moves the cursor to it, in one database transaction.
   * An event already there is left alone, and the cursor never moves to an older slot.
   */
  commit(through: Cursor, events: ReadonlyArray<ChainEvent>): Promise<void>;
  setTrusted(trusted: boolean): Promise<void>;
}

export type Held<T> = { readonly busy: true } | { readonly busy: false; readonly value: T };

export interface EventStore {
  genesisHash(): Promise<string | null>;
  /** Keeps the first one for good, and returns the one kept. */
  rememberGenesisHash(hash: string): Promise<string>;
  /** Starts tracking; an allowance already tracked is left as it is. */
  add(allowance: Address): Promise<void>;
  allowances(): Promise<TrackedAllowance[]>;
  events(allowance: Address): Promise<ChainEvent[]>;
  oldestTransaction(): Promise<Cursor | null>;
  /** Runs `work` alone on this allowance, or says `busy` without running it. */
  withAllowance<T>(
    allowance: Address,
    work: (session: AllowanceSession) => Promise<T>,
  ): Promise<Held<T>>;
}

export interface ReaderConfig {
  /** Of the cluster we read. */
  readonly genesisHash: string;
  readonly mints: ReadonlySet<Address>;
  /** An old finalized transaction, needed until we have stored one that is old enough. */
  readonly oldTransaction?: Signature | undefined;
  /** Signatures asked for at a time, at most 1000. */
  readonly pageSize?: number;
  /** New transactions `catchUp` handles in one visit, 200 unless set. */
  readonly maxTransactions?: number;
}

export interface ReaderDeps {
  readonly rpc: ChainRpc;
  readonly store: EventStore;
  readonly config: ReaderConfig;
}

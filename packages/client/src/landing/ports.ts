// The narrow interfaces landing depends on (ADR 0017). Nothing here can sign.
import type { Address, Base64EncodedWireTransaction, Blockhash, Signature } from '@solana/kit';

/** What is stored before the first send; enough to resume after a crash. */
export interface LandingRecord {
  readonly signature: Signature;
  readonly wireTransaction: Base64EncodedWireTransaction;
  readonly lastValidBlockHeight: bigint;
  /** The slot the blockhash was read at: the transaction cannot be in an earlier block. */
  readonly blockhashSlot: bigint;
}

export type SaveResult =
  | { readonly kind: 'saved' }
  | { readonly kind: 'already_recorded'; readonly record: LandingRecord };

/**
 * Every method must be durable when its promise resolves. `closeAsRejected` and `markResumed`
 * must also be atomic against each other, across processes: of the two, only the first can win.
 */
export interface RecordStore {
  /**
   * Stores the record durably. If an earlier run stored this signature, the bytes may have been
   * sent before: the stored record is left as it is and returned. A rejection leaves open whether
   * the record was stored.
   */
  save(record: LandingRecord): Promise<SaveResult>;
  /**
   * Closes the record of a refused transaction, unless it was resumed: `closed` means nobody will
   * ever send it. Rejects if there is no such record.
   */
  closeAsRejected(signature: Signature): Promise<'closed' | 'resumed'>;
  /**
   * Takes the record before sending it, unless it was closed: `resumed` means it can no longer be
   * closed. Resuming again is allowed. Rejects if there is no such record.
   */
  markResumed(signature: Signature): Promise<'resumed' | 'closed'>;
}

export type SendResult =
  | { readonly kind: 'sent' }
  /** The node's simulation refused it, so this call broadcast nothing. */
  | { readonly kind: 'refused'; readonly error: unknown; readonly alreadyProcessed: boolean };

export interface SignatureStatus {
  readonly slot: bigint;
  readonly confirmationStatus: 'processed' | 'confirmed' | 'finalized' | null;
  /** The transaction's error, or `null` if it succeeded. */
  readonly error: unknown;
}

export interface SignatureLookup {
  /** The slot the node answered from. */
  readonly contextSlot: bigint;
  readonly status: SignatureStatus | null;
}

export interface FinalizedHeight {
  readonly slot: bigint;
  readonly blockHeight: bigint;
}

/** The only calls landing makes. A rejected promise means the node gave no answer. */
export interface LandingRpc {
  sendTransaction(wire: Base64EncodedWireTransaction, signal?: AbortSignal): Promise<SendResult>;
  getSignatureStatus(
    signature: Signature,
    options: { readonly searchHistory: boolean },
    signal?: AbortSignal,
  ): Promise<SignatureLookup>;
  getFinalizedHeight(signal?: AbortSignal): Promise<FinalizedHeight>;
  /** The oldest slot whose block the node still holds. */
  getFirstAvailableBlock(signal?: AbortSignal): Promise<bigint>;
}

export interface Simulation {
  readonly unitsConsumed: bigint | undefined;
  readonly error: unknown;
  readonly logs: ReadonlyArray<string>;
}

export interface BlockhashLifetime {
  readonly blockhash: Blockhash;
  readonly lastValidBlockHeight: bigint;
}

export interface LatestBlockhash extends BlockhashLifetime {
  /** The slot the node answered from. */
  readonly contextSlot: bigint;
}

/** The only calls preparing a transaction makes. */
export interface PrepareRpc {
  simulate(wire: Base64EncodedWireTransaction, signal?: AbortSignal): Promise<Simulation>;
  getRecentPriorityFees(
    writableAccounts: ReadonlyArray<Address>,
    signal?: AbortSignal,
  ): Promise<ReadonlyArray<bigint>>;
  getLatestBlockhash(signal?: AbortSignal): Promise<LatestBlockhash>;
}

export interface Clock {
  /** Milliseconds; only differences are used. */
  now(): number;
  /** Resolves early, without failing, when the signal aborts. */
  sleep(milliseconds: number, signal?: AbortSignal): Promise<void>;
}

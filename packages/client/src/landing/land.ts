// Gets one signed transaction to an answer (ADR 0017). It holds no signer, so it cannot sign again.
import type { Signature } from '@solana/kit';
import { decodeTransactionFailure, type TransactionFailure } from '../errors.js';
import type { Clock, LandingRecord, LandingRpc, RecordStore, SignatureStatus } from './ports.js';
import {
  checkRecord,
  instructionPrograms,
  RecordClosedError,
  RecordMismatchError,
  RecordUncertainError,
  toRecord,
  type SignedForLanding,
} from './record.js';

export type LandingOutcome =
  | { readonly outcome: 'landed'; readonly signature: Signature; readonly slot: bigint }
  | {
      readonly outcome: 'failed';
      readonly signature: Signature;
      readonly slot: bigint;
      readonly failure: TransactionFailure;
    }
  /** Nothing was broadcast, so a new transaction may be signed. */
  | {
      readonly outcome: 'rejected';
      readonly signature: Signature;
      readonly failure: TransactionFailure;
    }
  /** It can never land, so a new transaction may be signed. */
  | { readonly outcome: 'expired'; readonly signature: Signature }
  /**
   * It may still land: do not sign a new one, `resume` with the stored record. With
   * `history_too_short` the node cannot tell, so resume against one that holds more history.
   */
  | {
      readonly outcome: 'unknown';
      readonly signature: Signature;
      readonly reason: 'aborted' | 'timed_out' | 'history_too_short';
      /** The last failed call to the node, if any. */
      readonly lastError?: unknown;
    };

export type ResumeOutcome = Exclude<LandingOutcome, { outcome: 'rejected' }>;

export interface LandingLimits {
  /** Between two sends of the same bytes. */
  readonly intervalMs: number;
  /** How long to watch before giving up as `unknown`. */
  readonly watchLimitMs: number;
}

export const DEFAULT_LANDING_LIMITS: LandingLimits = { intervalMs: 2000, watchLimitMs: 120_000 };

interface Watch {
  readonly record: LandingRecord;
  readonly store: RecordStore;
  readonly rpc: LandingRpc;
  readonly clock: Clock;
  readonly signal: AbortSignal | undefined;
  readonly limits: LandingLimits;
  /** True only until the first send of a transaction nobody can have sent before. */
  mayReject: boolean;
  /** Set once the finalized height has passed the last valid one, or a close may have happened. */
  stopSending: boolean;
  lastError: unknown;
}

type Answer<T> = { readonly value: T } | undefined;

/** Calls the node. No answer, or a caller who has stopped waiting, gives `undefined`. */
async function ask<T>(watch: Watch, call: () => Promise<T>): Promise<Answer<T>> {
  const { signal } = watch;
  if (signal?.aborted) return undefined;
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return { value: await Promise.race([call(), aborted.promise]) };
  } catch (error) {
    watch.lastError = error;
    return undefined;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

const failureOf = (watch: Watch, error: unknown) =>
  decodeTransactionFailure(error, instructionPrograms(watch.record.wireTransaction));

/** Money counts at `finalized`; anything lower is still pending. */
function verdict(watch: Watch, status: SignatureStatus | null): LandingOutcome | undefined {
  if (status?.confirmationStatus !== 'finalized') return undefined;
  const { signature } = watch.record;
  const { slot, error } = status;
  if (error === null) return { outcome: 'landed', signature, slot };
  return { outcome: 'failed', signature, slot, failure: failureOf(watch, error) };
}

/**
 * `rejected` needs the record closed, so that no recovery run can send these bytes after the
 * caller has signed a replacement.
 */
async function reject(watch: Watch, error: unknown): Promise<LandingOutcome | undefined> {
  const { signature } = watch.record;
  try {
    if ((await watch.store.closeAsRejected(signature)) !== 'closed') return undefined;
  } catch (closeError) {
    // It may be closed all the same, so this run only watches from here on.
    watch.stopSending = true;
    watch.lastError = closeError;
    return undefined;
  }
  return { outcome: 'rejected', signature, failure: failureOf(watch, error) };
}

/** Sends the recorded bytes. Only the very first send can end as `rejected`. */
async function broadcast(watch: Watch): Promise<LandingOutcome | undefined> {
  if (watch.stopSending || watch.signal?.aborted) return undefined;
  const { wireTransaction } = watch.record;
  const mayReject = watch.mayReject;
  watch.mayReject = false;
  const sent = await ask(watch, () => watch.rpc.sendTransaction(wireTransaction, watch.signal));
  if (!mayReject || sent?.value.kind !== 'refused' || sent.value.alreadyProcessed) return undefined;
  return reject(watch, sent.value.error);
}

const lookUp = (watch: Watch, searchHistory: boolean) =>
  ask(watch, () =>
    watch.rpc.getSignatureStatus(watch.record.signature, { searchHistory }, watch.signal),
  );

/**
 * `expired` needs three answers, asked in this order: the finalized height above the last valid
 * one; a lookup with history, from a slot at least as new, that finds nothing; and history that
 * reaches back to the slot the blockhash was read at.
 */
async function checkExpiry(watch: Watch): Promise<LandingOutcome | undefined> {
  const height = await ask(watch, () => watch.rpc.getFinalizedHeight(watch.signal));
  if (height === undefined || height.value.blockHeight <= watch.record.lastValidBlockHeight) {
    return undefined;
  }
  watch.stopSending = true;
  const last = await lookUp(watch, true);
  if (last === undefined) return undefined;
  const { status, contextSlot } = last.value;
  if (status !== null) return verdict(watch, status);
  if (contextSlot < height.value.slot) return undefined;
  return checkHistory(watch);
}

/** An empty lookup proves nothing if the node has dropped the blocks it could have been in. */
async function checkHistory(watch: Watch): Promise<LandingOutcome | undefined> {
  const oldest = await ask(watch, () => watch.rpc.getFirstAvailableBlock(watch.signal));
  if (oldest === undefined) return undefined;
  // Waiting cannot bring history back, so this ends the watch.
  if (oldest.value > watch.record.blockhashSlot) return giveUp(watch, 'history_too_short');
  return { outcome: 'expired', signature: watch.record.signature };
}

/** One round: send, look, and see whether it can still land. */
async function step(watch: Watch): Promise<LandingOutcome | undefined> {
  const rejected = await broadcast(watch);
  if (rejected !== undefined) return rejected;
  const found = await lookUp(watch, false);
  return verdict(watch, found?.value.status ?? null) ?? (await checkExpiry(watch));
}

type UnknownReason = Extract<LandingOutcome, { outcome: 'unknown' }>['reason'];

function giveUp(watch: Watch, reason: UnknownReason): LandingOutcome {
  const { signature } = watch.record;
  if (watch.lastError === undefined) return { outcome: 'unknown', signature, reason };
  return { outcome: 'unknown', signature, reason, lastError: watch.lastError };
}

async function follow(watch: Watch): Promise<LandingOutcome> {
  const deadline = watch.clock.now() + watch.limits.watchLimitMs;
  for (;;) {
    const outcome = await step(watch);
    if (outcome !== undefined) return outcome;
    if (watch.signal?.aborted) return giveUp(watch, 'aborted');
    if (watch.clock.now() >= deadline) return giveUp(watch, 'timed_out');
    await watch.clock.sleep(watch.limits.intervalMs, watch.signal);
    if (watch.signal?.aborted) return giveUp(watch, 'aborted');
  }
}

type WatchSetup = Omit<Watch, 'stopSending' | 'lastError'>;

const startWatch = (setup: WatchSetup): Watch => ({
  ...setup,
  stopSending: false,
  lastError: undefined,
});

function checkLimits({ intervalMs, watchLimitMs }: LandingLimits): void {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError('the landing interval must be a time above zero');
  }
  if (!Number.isFinite(watchLimitMs) || watchLimitMs < 0) {
    throw new RangeError('the watch limit must be a time of zero or more');
  }
}

/**
 * Stores the record. One stored earlier replaces ours, since its height and slot are those the
 * first run checked; from then on this is a recovery.
 */
async function claim(store: RecordStore, ours: LandingRecord) {
  const saved = await store.save(ours).catch((cause: unknown) => {
    throw new RecordUncertainError(
      `${ours.signature} may or may not be recorded: land the same transaction again`,
      { cause },
    );
  });
  if (saved.kind === 'saved') return { record: ours, mayReject: true };
  const record = checkRecord(saved.record);
  if (record.signature !== ours.signature) {
    throw new RecordMismatchError(`the store returned another record for ${ours.signature}`);
  }
  await take(store, record);
  return { record, mayReject: false };
}

/** Takes a stored record for sending. Rejects, with nothing sent, if it is closed. */
async function take(store: RecordStore, { signature }: LandingRecord): Promise<void> {
  if ((await store.markResumed(signature)) === 'closed') {
    throw new RecordClosedError(`${signature} was rejected: its record is closed`);
  }
}

/**
 * Records the transaction, then sends it until there is an answer. Rejects, with nothing sent by
 * this call, if the transaction cannot be landed or its record is closed, and with
 * `RecordUncertainError` if storing it failed: then land the same transaction again.
 */
export async function land(
  signed: SignedForLanding,
  store: RecordStore,
  rpc: LandingRpc,
  clock: Clock,
  signal?: AbortSignal,
  limits: LandingLimits = DEFAULT_LANDING_LIMITS,
): Promise<LandingOutcome> {
  checkLimits(limits);
  const { record, mayReject } = await claim(store, toRecord(signed));
  return follow(startWatch({ record, store, rpc, clock, signal, limits, mayReject }));
}

/**
 * Follows a stored record, after marking it so that it can no longer be closed. It may have been
 * sent before, so it is never `rejected`.
 */
export async function resume(
  stored: LandingRecord,
  store: RecordStore,
  rpc: LandingRpc,
  clock: Clock,
  signal?: AbortSignal,
  limits: LandingLimits = DEFAULT_LANDING_LIMITS,
): Promise<ResumeOutcome> {
  checkLimits(limits);
  const record = checkRecord(stored);
  await take(store, record);
  const mayReject = false;
  const outcome = await follow(
    startWatch({ record, store, rpc, clock, signal, limits, mayReject }),
  );
  if (outcome.outcome === 'rejected') throw new Error('unreachable: resume cannot reject');
  return outcome;
}

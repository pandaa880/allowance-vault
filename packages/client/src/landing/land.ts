// Gets one signed transaction to an answer (ADR 0017). It holds no signer, so it cannot sign again.
import type { Signature } from '@solana/kit';
import { decodeTransactionFailure, type TransactionFailure } from '../errors.js';
import type { Clock, LandingRecord, LandingRpc, RecordStore, SignatureStatus } from './ports.js';
import { checkRecord, instructionPrograms, toRecord, type SignedTransaction } from './record.js';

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
  /** It may still land: do not sign a new one, `resume` with the stored record. */
  | {
      readonly outcome: 'unknown';
      readonly signature: Signature;
      readonly reason: 'aborted' | 'timed_out';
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
  readonly rpc: LandingRpc;
  readonly clock: Clock;
  readonly signal: AbortSignal | undefined;
  readonly limits: LandingLimits;
  /** True only until the first send of a transaction nobody can have sent before. */
  mayReject: boolean;
  /** Set once the finalized height has passed the last valid one. */
  blockhashRanOut: boolean;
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

/** Sends the recorded bytes. Only the very first send can end as `rejected`. */
async function broadcast(watch: Watch): Promise<LandingOutcome | undefined> {
  if (watch.blockhashRanOut || watch.signal?.aborted) return undefined;
  const { wireTransaction, signature } = watch.record;
  const mayReject = watch.mayReject;
  watch.mayReject = false;
  const sent = await ask(watch, () => watch.rpc.sendTransaction(wireTransaction, watch.signal));
  if (!mayReject || sent?.value.kind !== 'refused' || sent.value.alreadyProcessed) return undefined;
  return { outcome: 'rejected', signature, failure: failureOf(watch, sent.value.error) };
}

const lookUp = (watch: Watch, searchHistory: boolean) =>
  ask(watch, () =>
    watch.rpc.getSignatureStatus(watch.record.signature, { searchHistory }, watch.signal),
  );

/**
 * `expired` needs the finalized height above the last valid one and then, asked afterwards, a
 * lookup with history, answered from a slot at least as new, that finds nothing.
 */
async function checkExpiry(watch: Watch): Promise<LandingOutcome | undefined> {
  const height = await ask(watch, () => watch.rpc.getFinalizedHeight(watch.signal));
  if (height === undefined || height.value.blockHeight <= watch.record.lastValidBlockHeight) {
    return undefined;
  }
  watch.blockhashRanOut = true;
  const last = await lookUp(watch, true);
  if (last === undefined) return undefined;
  const { status, contextSlot } = last.value;
  if (status !== null) return verdict(watch, status);
  if (contextSlot < height.value.slot) return undefined;
  return { outcome: 'expired', signature: watch.record.signature };
}

/** One round: send, look, and see whether it can still land. */
async function step(watch: Watch): Promise<LandingOutcome | undefined> {
  const rejected = await broadcast(watch);
  if (rejected !== undefined) return rejected;
  const found = await lookUp(watch, false);
  return verdict(watch, found?.value.status ?? null) ?? (await checkExpiry(watch));
}

function giveUp(watch: Watch, reason: 'aborted' | 'timed_out'): LandingOutcome {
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

const startWatch = (
  record: LandingRecord,
  rpc: LandingRpc,
  clock: Clock,
  signal: AbortSignal | undefined,
  limits: LandingLimits,
  mayReject: boolean,
): Watch => ({
  record,
  rpc,
  clock,
  signal,
  limits,
  mayReject,
  blockhashRanOut: false,
  lastError: undefined,
});

/**
 * Records the transaction, then sends it until there is an answer. Rejects, with nothing sent, if
 * the transaction is not fully signed or the record cannot be stored.
 */
export async function land(
  transaction: SignedTransaction,
  store: RecordStore,
  rpc: LandingRpc,
  clock: Clock,
  signal?: AbortSignal,
  limits: LandingLimits = DEFAULT_LANDING_LIMITS,
): Promise<LandingOutcome> {
  const record = toRecord(transaction);
  const saved = await store.save(record);
  return follow(startWatch(record, rpc, clock, signal, limits, saved === 'saved'));
}

/** Follows a stored record. It may have been sent before, so it is never `rejected`. */
export async function resume(
  stored: LandingRecord,
  rpc: LandingRpc,
  clock: Clock,
  signal?: AbortSignal,
  limits: LandingLimits = DEFAULT_LANDING_LIMITS,
): Promise<ResumeOutcome> {
  const record = checkRecord(stored);
  const outcome = await follow(startWatch(record, rpc, clock, signal, limits, false));
  if (outcome.outcome === 'rejected') throw new Error('unreachable: resume cannot reject');
  return outcome;
}

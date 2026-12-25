// From the cursor to now, oldest first (ADR 0018, points 3 to 6).
import { ALLOWANCE_VAULT_PROGRAM_ADDRESS } from '@allowance-vault/client';
import type { Address, Signature } from '@solana/kit';
import { decodeEvents } from '../domain/chain-events.js';
import {
  CursorLostError,
  EventConflictError,
  EventDecodeError,
  NodeAnswerError,
} from '../domain/errors.js';
import type { AllowanceSession, Cursor, ListedTransaction, ReaderDeps } from './ports.js';

const PAGE_SIZE = 1_000;
const MAX_TRANSACTIONS = 200;

interface Gap {
  /** Oldest first. */
  readonly transactions: ListedTransaction[];
  /** Every signature the node listed, also those from before the cursor's slot. */
  readonly listed: ReadonlySet<Signature>;
}

/**
 * Everything listed since the cursor, oldest first. It pages back past the cursor's whole slot,
 * since the order within a slot is not relied on.
 *
 * The list comes newest first, so it is held whole, however few of it a visit handles: memory and
 * requests grow with the backlog, at some hundred bytes and a thousandth of a request for each
 * transaction.
 */
async function listGap(
  deps: ReaderDeps,
  allowance: Address,
  from: Cursor | null,
  signal?: AbortSignal,
): Promise<Gap> {
  const limit = deps.config.pageSize ?? PAGE_SIZE;
  const gap: ListedTransaction[] = [];
  const seen = new Set<Signature>();
  let oldest: Cursor | undefined;
  for (;;) {
    const before = oldest?.signature;
    const page = await deps.rpc.getSignatures(allowance, { before, limit }, signal);
    if (page.length === 0) break;
    for (const entry of page) {
      // Either would make paging skip or never end.
      if (seen.has(entry.signature)) throw new NodeAnswerError('a signature was listed twice');
      if (oldest !== undefined && entry.slot > oldest.slot) {
        throw new NodeAnswerError('signatures were not listed newest first');
      }
      seen.add(entry.signature);
      oldest = entry;
      if (from !== null && entry.slot < from.slot) return complete(gap, from, seen);
      if (entry.signature !== from?.signature) gap.push(entry);
    }
  }
  return complete(gap, from, seen);
}

/** A finalized transaction does not vanish, so a list without the cursor is not a full one. */
function complete(
  gap: ListedTransaction[],
  from: Cursor | null,
  listed: ReadonlySet<Signature>,
): Gap {
  if (from !== null && !listed.has(from.signature)) {
    throw new CursorLostError(`the node no longer lists ${from.signature}`);
  }
  return { transactions: gap.toReversed(), listed };
}

/**
 * The oldest `max` transactions after the cursor's slot, and whatever is listed of that slot. The
 * latter is read again on every visit and does not count: if it did, a slot holding `max` of them
 * would hold the cursor for ever. So a slot may be cut, and the next visit reads all of it.
 */
function portion(
  gap: ReadonlyArray<ListedTransaction>,
  from: Cursor | null,
  max: number,
): ReadonlyArray<ListedTransaction> {
  const again = gap.filter((entry) => entry.slot === from?.slot).length;
  return gap.slice(0, again + Math.max(max, 1));
}

async function store(
  deps: ReaderDeps,
  session: AllowanceSession,
  allowance: Address,
  listed: ListedTransaction,
  lost: Cursor | undefined,
  signal?: AbortSignal,
): Promise<void> {
  // A cursor the node does not list gives way only to a later slot.
  const through = lost !== undefined && listed.slot <= lost.slot ? lost : listed;
  // It has no events, and anyone can send one the node cannot return in a form we know.
  if (listed.failed) return session.commit(through, []);
  const transaction = await deps.rpc.getTransaction(listed.signature, signal);
  if (transaction === null) {
    throw new NodeAnswerError(`the node lists ${listed.signature} and cannot return it`);
  }
  if (transaction.slot !== listed.slot) {
    throw new NodeAnswerError(`the node gives two slots for ${listed.signature}`);
  }
  if (transaction.failed) {
    throw new NodeAnswerError(`the node lists ${listed.signature} as successful, then as failed`);
  }
  // Another allowance's events in the same transaction are left to its own cursor.
  const events = decodeEvents(transaction, ALLOWANCE_VAULT_PROGRAM_ADDRESS).filter(
    (event) => event.allowance === allowance,
  );
  await session.commit(through, events);
}

export interface ReadOptions {
  /** How many new transactions to handle; all of them unless set. */
  readonly max?: number;
  /** The cursor of before. It stays for as long as the node does not list it. */
  readonly keep?: Cursor | null | undefined;
}

export interface Read {
  /** Some of what is listed is left for the next time. */
  readonly more: boolean;
  readonly listed: ReadonlySet<Signature>;
}

/** Stores what is newer than `from`; `null` reads the whole history. */
export async function readFrom(
  deps: ReaderDeps,
  session: AllowanceSession,
  allowance: Address,
  from: Cursor | null,
  { max = Infinity, keep }: ReadOptions = {},
  signal?: AbortSignal,
): Promise<Read> {
  try {
    const { transactions, listed } = await listGap(deps, allowance, from, signal);
    const lost = keep && !listed.has(keep.signature) ? keep : undefined;
    const now = portion(transactions, from, max);
    for (const entry of now) {
      signal?.throwIfAborted();
      await store(deps, session, allowance, entry, lost, signal);
    }
    return { more: now.length < transactions.length, listed };
  } catch (error) {
    if (isBadHistory(error)) await distrust(session, error);
    throw error;
  }
}

async function distrust(session: AllowanceSession, reason: unknown): Promise<void> {
  try {
    await session.setTrusted(false);
  } catch (error) {
    const what = 'the allowance could not be marked as not trusted';
    throw new AggregateError([reason, error], what, { cause: error });
  }
}

/** What we hold may be wrong or incomplete, unlike when the node is only unreachable. */
const isBadHistory = (error: unknown): boolean =>
  error instanceof CursorLostError ||
  error instanceof EventConflictError ||
  error instanceof EventDecodeError;

/**
 * One visit. `more` means the work limit was reached: visit again, without waiting. `busy` means
 * another reader holds the allowance, and nothing was done.
 */
export async function catchUp(
  deps: ReaderDeps,
  allowance: Address,
  signal?: AbortSignal,
): Promise<'done' | 'more' | 'busy'> {
  const max = deps.config.maxTransactions ?? MAX_TRANSACTIONS;
  const held = await deps.store.withAllowance(allowance, async (session) =>
    readFrom(deps, session, allowance, await session.cursor(), { max }, signal),
  );
  if (held.busy) return 'busy';
  return held.value.more ? 'more' : 'done';
}

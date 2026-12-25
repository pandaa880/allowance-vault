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
import type { AllowanceSession, Cursor, ReaderDeps } from './ports.js';

const PAGE_SIZE = 1_000;

/**
 * Everything listed since the cursor, oldest first. It pages back past the cursor's whole slot,
 * since the order within a slot is not relied on.
 */
async function listGap(
  deps: ReaderDeps,
  allowance: Address,
  from: Cursor | null,
  signal?: AbortSignal,
): Promise<Cursor[]> {
  const limit = deps.config.pageSize ?? PAGE_SIZE;
  const gap: Cursor[] = [];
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
function complete(gap: Cursor[], from: Cursor | null, seen: ReadonlySet<Signature>): Cursor[] {
  if (from !== null && !seen.has(from.signature)) {
    throw new CursorLostError(`the node no longer lists ${from.signature}`);
  }
  return gap.toReversed();
}

async function store(
  deps: ReaderDeps,
  session: AllowanceSession,
  allowance: Address,
  listed: Cursor,
  signal?: AbortSignal,
): Promise<void> {
  const transaction = await deps.rpc.getTransaction(listed.signature, signal);
  if (transaction === null) {
    throw new NodeAnswerError(`the node lists ${listed.signature} and cannot return it`);
  }
  if (transaction.slot !== listed.slot) {
    throw new NodeAnswerError(`the node gives two slots for ${listed.signature}`);
  }
  // Another allowance's events in the same transaction are left to its own cursor.
  const events = decodeEvents(transaction, ALLOWANCE_VAULT_PROGRAM_ADDRESS).filter(
    (event) => event.allowance === allowance,
  );
  await session.commit(listed, events);
}

/** Stores what is newer than `from`; `null` reads the whole history. */
export async function readFrom(
  deps: ReaderDeps,
  session: AllowanceSession,
  allowance: Address,
  from: Cursor | null,
  signal?: AbortSignal,
): Promise<void> {
  try {
    for (const listed of await listGap(deps, allowance, from, signal)) {
      signal?.throwIfAborted();
      await store(deps, session, allowance, listed, signal);
    }
  } catch (error) {
    if (isBadHistory(error)) await session.setTrusted(false);
    throw error;
  }
}

/** What we hold may be wrong or incomplete, unlike when the node is only unreachable. */
const isBadHistory = (error: unknown): boolean =>
  error instanceof CursorLostError ||
  error instanceof EventConflictError ||
  error instanceof EventDecodeError;

/** One run. `busy` means another reader holds the allowance, and nothing was done. */
export async function catchUp(
  deps: ReaderDeps,
  allowance: Address,
  signal?: AbortSignal,
): Promise<'done' | 'busy'> {
  const held = await deps.store.withAllowance(allowance, async (session) => {
    await readFrom(deps, session, allowance, await session.cursor(), signal);
  });
  return held.busy ? 'busy' : 'done';
}

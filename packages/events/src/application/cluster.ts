// Is this the cluster we mean, and does the node keep history (ADR 0018, point 8)?
import type { Signature } from '@solana/kit';
import { NodeRefusedError } from '../domain/errors.js';
import type { ReaderDeps } from './ports.js';

/**
 * A node answers for about 300 slots from its status cache even without history. The margin keeps
 * a transaction of this age well outside it.
 */
export const OLD_TRANSACTION_MIN_AGE_SLOTS = 1_000n;

/** The node and the database both belong to the configured cluster. */
export async function checkCluster(deps: ReaderDeps, signal?: AbortSignal): Promise<void> {
  const genesis = await deps.rpc.getGenesisHash(signal);
  if (genesis !== deps.config.genesisHash) throw new NodeRefusedError('wrong_genesis');
  const remembered = await deps.store.genesisHash();
  if (remembered !== null && remembered !== genesis) throw new NodeRefusedError('wrong_database');
}

/** Only after every check, so a mistake in the configuration is not written down. */
export async function rememberCluster(deps: ReaderDeps): Promise<void> {
  const kept = await deps.store.rememberGenesisHash(deps.config.genesisHash);
  if (kept !== deps.config.genesisHash) throw new NodeRefusedError('wrong_database');
}

async function transactionToFind(deps: ReaderDeps, signal?: AbortSignal): Promise<Signature> {
  const stored = await deps.store.oldestTransaction();
  if (stored !== null) {
    const { contextSlot } = await deps.rpc.getSignatureStatus(stored.signature, signal);
    if (contextSlot - stored.slot >= OLD_TRANSACTION_MIN_AGE_SLOTS) return stored.signature;
  }
  const { oldTransaction } = deps.config;
  if (oldTransaction === undefined) throw new NodeRefusedError('no_old_transaction');
  return oldTransaction;
}

async function checkHistory(deps: ReaderDeps, signal?: AbortSignal): Promise<void> {
  const signature = await transactionToFind(deps, signal);
  const { contextSlot, status } = await deps.rpc.getSignatureStatus(signature, signal);
  if (status === null || !status.finalized) throw new NodeRefusedError('history_missing');
  if (contextSlot - status.slot < OLD_TRANSACTION_MIN_AGE_SLOTS) {
    throw new NodeRefusedError('transaction_too_recent');
  }
  const transaction = await deps.rpc.getTransaction(signature, signal);
  if (transaction === null) throw new NodeRefusedError('history_missing');
}

/** Throws `NodeRefusedError` if the node must not be read from. Call it before reading. */
export async function checkNode(deps: ReaderDeps, signal?: AbortSignal): Promise<void> {
  await checkCluster(deps, signal);
  await checkHistory(deps, signal);
  await rememberCluster(deps);
}

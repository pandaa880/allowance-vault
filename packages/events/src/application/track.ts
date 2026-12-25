// Only tracked allowances are read, so this is what keeps a stranger's out (ADR 0018, point 1).
import { findAllowanceAddress } from '@allowance-vault/client';
import type { Address } from '@solana/kit';
import { TrackRefusedError } from '../domain/errors.js';
import { decodeAllowance } from './accounts.js';
import { checkCluster, rememberCluster } from './cluster.js';
import type { RawAccount, ReaderDeps } from './ports.js';

async function check(deps: ReaderDeps, address: Address, account: RawAccount): Promise<void> {
  const decoded = decodeAllowance(account);
  if (!decoded.ok) {
    throw new TrackRefusedError(
      decoded.reason === 'foreign_owner' ? 'foreign_owner' : 'not_an_allowance',
    );
  }
  const { sender, id, mint } = decoded.data;
  if ((await findAllowanceAddress(sender, id)) !== address) {
    throw new TrackRefusedError('wrong_address');
  }
  if (!deps.config.mints.has(mint)) throw new TrackRefusedError('unknown_mint');
}

/** Starts reading an allowance. It stays distrusted until a sweep agrees with the chain. */
export async function track(
  deps: ReaderDeps,
  address: Address,
  signal?: AbortSignal,
): Promise<void> {
  await checkCluster(deps, signal);
  const { accounts } = await deps.rpc.getAccounts([address], {}, signal);
  const account = accounts[0];
  if (account === undefined || account === null) throw new TrackRefusedError('missing_account');
  await check(deps, address, account);
  await rememberCluster(deps);
  await deps.store.add(address);
}

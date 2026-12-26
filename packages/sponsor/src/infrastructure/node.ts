// The questions the sponsor asks a Solana node. A missing answer is an error, never a yes.
import {
  getBase64Decoder,
  type Base64EncodedWireTransaction,
  type GetAccountInfoApi,
  type GetGenesisHashApi,
  type Rpc,
  type SimulateTransactionApi,
} from '@solana/kit';
import { z } from 'zod';

import type { Simulate } from '../application/co-sign.js';
import type { AccountExists } from '../application/give.js';

export type SponsorNodeApi = GetAccountInfoApi & GetGenesisHashApi & SimulateTransactionApi;

export const DEVNET_GENESIS_HASH = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';

const TIMEOUT_MS = 10_000;

// kit does not check answers.
const present = z.unknown().refine((value) => value !== undefined, 'a field is missing');
const simulation = z.object({ value: z.object({ err: present }) });
const accountInfo = z.object({ value: z.object({ lamports: z.unknown() }).nullable() });

const limited = (signal?: AbortSignal) => {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  return { abortSignal: signal ? AbortSignal.any([signal, timeout]) : timeout };
};

export class WrongClusterError extends Error {
  override readonly name = 'WrongClusterError';
}

/** Ask once before the first signature: these keys must never sign for another cluster. */
export async function assertCluster(
  rpc: Rpc<SponsorNodeApi>,
  genesisHash: string = DEVNET_GENESIS_HASH,
): Promise<void> {
  const actual: string = await rpc.getGenesisHash().send(limited());
  if (actual !== genesisHash) throw new WrongClusterError('the node is on another cluster');
}

/** Runs exactly these bytes, so an expired or foreign blockhash fails here too. */
export const createSimulate =
  (rpc: Rpc<SponsorNodeApi>): Simulate =>
  async (wire, signal) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the brand says base64
    const encoded = getBase64Decoder().decode(wire) as Base64EncodedWireTransaction;
    const answer = await rpc
      .simulateTransaction(encoded, {
        encoding: 'base64',
        commitment: 'confirmed',
        replaceRecentBlockhash: false,
        // The sponsor has not signed yet. The other signatures were checked before.
        sigVerify: false,
      })
      .send(limited(signal));
    return simulation.parse(answer).value.err === null;
  };

export const createAccountExists =
  (rpc: Rpc<SponsorNodeApi>): AccountExists =>
  async (account, signal) => {
    const answer = await rpc
      .getAccountInfo(account, { encoding: 'base64', commitment: 'confirmed' })
      .send(limited(signal));
    return accountInfo.parse(answer).value !== null;
  };

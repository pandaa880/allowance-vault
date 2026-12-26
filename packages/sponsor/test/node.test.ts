import { createSolanaRpcFromTransport, type RpcTransport } from '@solana/kit';
import { describe, expect, it, vi } from 'vitest';

import {
  assertCluster,
  createAccountExists,
  createSimulate,
  DEVNET_GENESIS_HASH,
  WrongClusterError,
} from '../src/index.js';
import { createWorld } from './support/vault-instructions.js';

/** A node that gives one answer to everything. */
function answering(result: unknown) {
  const transport = vi.fn<() => Promise<unknown>>(async () => ({
    jsonrpc: '2.0',
    id: '1',
    result,
  }));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the test plays the network
  return { transport, rpc: createSolanaRpcFromTransport(transport as unknown as RpcTransport) };
}

const at = (value: unknown) => ({ context: { slot: 1 }, value });

describe('simulating', () => {
  it('sends the very bytes, with their own blockhash and without checking signatures', async () => {
    const { rpc, transport } = answering(at({ err: null, logs: [] }));
    expect(await createSimulate(rpc)(new Uint8Array([1, 2, 3]))).toBe(true);
    expect(transport).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          method: 'simulateTransaction',
          params: [
            'AQID',
            expect.objectContaining({ replaceRecentBlockhash: false, sigVerify: false }),
          ],
        }),
      }),
    );
  });

  it('says no when the node reports an error, and rejects an answer without a result', async () => {
    const wire = new Uint8Array([1]);
    const failing = answering(at({ err: 'BlockhashNotFound', logs: [] })).rpc;
    expect(await createSimulate(failing)(wire)).toBe(false);
    await expect(createSimulate(answering(at({ logs: [] })).rpc)(wire)).rejects.toThrow(
      'a field is missing',
    );
  });
});

describe('looking for an account', () => {
  it('tells there from not there, and rejects anything else', async () => {
    const { sender } = await createWorld();
    const ask = (result: unknown) => createAccountExists(answering(result).rpc)(sender.address);
    expect(await ask(at({ lamports: 1 }))).toBe(true);
    expect(await ask(at(null))).toBe(false);
    await expect(ask({ context: { slot: 1 } })).rejects.toThrow('expected object');
    await expect(ask(at(false))).rejects.toThrow('expected object');
  });
});

describe('the cluster', () => {
  it('must be devnet unless told otherwise', async () => {
    await assertCluster(answering(DEVNET_GENESIS_HASH).rpc);
    const mainnet = answering('5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d').rpc;
    await expect(assertCluster(mainnet)).rejects.toThrow(WrongClusterError);
    await assertCluster(answering('local').rpc, 'local');
  });
});

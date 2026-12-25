import { createSolanaRpc, signature, type Base64EncodedWireTransaction } from '@solana/kit';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { decodeTransactionFailure } from '../src/errors.js';
import { ALLOWANCE_VAULT_PROGRAM_ADDRESS } from '../src/generated/index.js';
import { createClusterRpc } from '../src/landing/rpc.js';
import { signedTransaction } from './support/transactions.js';

const SIGNATURE = signature(
  '2AXDGYSE4f2sz7tvMMzyHvUfcoJmxudvdhBcmiUSo6iuCXagjUCKEQF21awZnUGxmwD4m9vGXuC3qieHXJQHAcT5',
);
const requestSchema = z.object({ method: z.string(), params: z.unknown() });

let wire: Base64EncodedWireTransaction;
beforeAll(async () => {
  ({ wire } = await signedTransaction());
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** A node that answers each request with this JSON-RPC body, read by kit's own HTTP transport. */
function node(body: Record<string, unknown>) {
  const calls: z.infer<typeof requestSchema>[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, init: { body: string }) => {
    calls.push(requestSchema.parse(JSON.parse(init.body)));
    return Response.json({ jsonrpc: '2.0', id: '1', ...body });
  });
  return { calls, rpc: createClusterRpc(createSolanaRpc('http://node.invalid')) };
}

describe('the kit adapter', () => {
  it('sends the bytes with no retries of the node and checks them at `confirmed`', async () => {
    const { calls, rpc } = node({ result: SIGNATURE });

    expect(await rpc.sendTransaction(wire)).toEqual({ kind: 'sent' });
    expect(calls[0]).toMatchObject({
      method: 'sendTransaction',
      params: [wire, { encoding: 'base64', maxRetries: 0, preflightCommitment: 'confirmed' }],
    });
  });

  it('reports a failed preflight as a refusal that can be decoded', async () => {
    const { rpc } = node({
      error: {
        code: -32002,
        message: 'Transaction simulation failed',
        data: { err: { InstructionError: [0, { Custom: 6033 }] }, logs: [] },
      },
    });

    const result = await rpc.sendTransaction(wire);

    if (result.kind !== 'refused') throw new Error('should be refused');
    expect(result.alreadyProcessed).toBe(false);
    expect(decodeTransactionFailure(result.error, [ALLOWANCE_VAULT_PROGRAM_ADDRESS])).toMatchObject(
      { name: 'CapExceeded' },
    );
  });

  it('says when the refusal is that it was already processed', async () => {
    const { rpc } = node({
      error: {
        code: -32002,
        message: 'Transaction simulation failed',
        data: { err: 'AlreadyProcessed', logs: [] },
      },
    });

    expect(await rpc.sendTransaction(wire)).toMatchObject({
      kind: 'refused',
      alreadyProcessed: true,
    });
  });

  it('throws, and does not call it a refusal, when the node is unwell', async () => {
    const { rpc } = node({ error: { code: -32005, message: 'Node is behind', data: {} } });

    await expect(rpc.sendTransaction(wire)).rejects.toThrow(/behind/i);
  });

  it('looks a signature up with or without history', async () => {
    const status = {
      slot: 7,
      confirmations: null,
      confirmationStatus: 'finalized',
      err: null,
      status: { Ok: null },
    };
    const { calls, rpc } = node({ result: { context: { slot: 9 }, value: [status] } });

    const lookup = await rpc.getSignatureStatus(SIGNATURE, { searchHistory: true });

    expect(calls[0]?.params).toEqual([[SIGNATURE], { searchTransactionHistory: true }]);
    expect(lookup).toMatchObject({ status: { confirmationStatus: 'finalized', error: null } });
    expect(lookup.contextSlot).toBe(9n);
  });

  it('reads the finalized height together with its slot', async () => {
    const { calls, rpc } = node({ result: { absoluteSlot: 1200, blockHeight: 1100 } });

    await rpc.getFinalizedHeight();

    // kit leaves `finalized` out of the request: it is the node's default.
    expect(calls[0]).toMatchObject({ method: 'getEpochInfo', params: [] });
  });

  it('gives up on a node that never answers', async () => {
    vi.stubGlobal(
      'fetch',
      (_url: unknown, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('timed out')));
        }),
    );
    const rpc = createClusterRpc(createSolanaRpc('http://node.invalid'), { requestTimeoutMs: 1 });

    await expect(rpc.getFinalizedHeight()).rejects.toThrow(/aborted due to timeout/);
  });
});

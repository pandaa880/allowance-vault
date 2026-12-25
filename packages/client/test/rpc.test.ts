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

const status = {
  slot: 7,
  confirmations: null,
  confirmationStatus: 'finalized',
  err: null,
  status: { Ok: null },
};
const answer = (value: unknown[]) => ({ result: { context: { slot: 9 }, value } });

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

  it.each([true, false])('looks a signature up with history: %s', async (searchHistory) => {
    const { calls, rpc } = node(answer([status]));

    const lookup = await rpc.getSignatureStatus(SIGNATURE, { searchHistory });

    expect(calls[0]?.params).toEqual([[SIGNATURE], { searchTransactionHistory: searchHistory }]);
    expect(lookup).toEqual({
      contextSlot: 9n,
      status: { slot: 7n, confirmationStatus: 'finalized', error: null },
    });
  });

  it('keeps the error of a failed transaction', async () => {
    const err = { InstructionError: [0, { Custom: 6033 }] };
    const { rpc } = node(answer([{ ...status, err, status: { Err: err } }]));

    const lookup = await rpc.getSignatureStatus(SIGNATURE, { searchHistory: true });

    expect(
      decodeTransactionFailure(lookup.status?.error, [ALLOWANCE_VAULT_PROGRAM_ADDRESS]),
    ).toMatchObject({ name: 'CapExceeded' });
  });

  it('says `null` for a signature the node has not seen', async () => {
    const { rpc } = node(answer([null]));

    expect(await rpc.getSignatureStatus(SIGNATURE, { searchHistory: true })).toEqual({
      contextSlot: 9n,
      status: null,
    });
  });

  it('does not take an empty answer for `not seen`', async () => {
    const { rpc } = node(answer([]));

    await expect(rpc.getSignatureStatus(SIGNATURE, { searchHistory: true })).rejects.toThrow(
      z.ZodError,
    );
  });

  it('does not take a status without `err` for an answer', async () => {
    const { rpc } = node(answer([{ slot: 7, confirmationStatus: 'finalized' }]));

    await expect(rpc.getSignatureStatus(SIGNATURE, { searchHistory: true })).rejects.toThrow(
      /without `err`/,
    );
  });

  it.each([{ absoluteSlot: 1200 }, { blockHeight: 1100 }, {}])(
    'does not take %o for a finalized height',
    async (result) => {
      await expect(node({ result }).rpc.getFinalizedHeight()).rejects.toThrow(z.ZodError);
    },
  );

  it('reads the finalized height together with its slot', async () => {
    const { calls, rpc } = node({ result: { absoluteSlot: 1200, blockHeight: 1100 } });

    expect(await rpc.getFinalizedHeight()).toEqual({ slot: 1200n, blockHeight: 1100n });
    // kit leaves `finalized` out of the request: it is the node's default.
    expect(calls[0]).toMatchObject({ method: 'getEpochInfo', params: [] });
  });

  it('reads the oldest block the node holds', async () => {
    const { calls, rpc } = node({ result: 42 });

    expect(await rpc.getFirstAvailableBlock()).toBe(42n);
    expect(calls[0]?.method).toBe('getFirstAvailableBlock');
  });

  it('simulates without checking signatures, on a fresh blockhash', async () => {
    const { calls, rpc } = node({
      result: { context: { slot: 9 }, value: { err: null, logs: ['a'], unitsConsumed: 321 } },
    });

    expect(await rpc.simulate(wire)).toEqual({ unitsConsumed: 321n, error: null, logs: ['a'] });
    expect(calls[0]).toMatchObject({
      method: 'simulateTransaction',
      params: [wire, { replaceRecentBlockhash: true, sigVerify: false, encoding: 'base64' }],
    });
  });

  it('reads the recent priority fees of the accounts', async () => {
    const { calls, rpc } = node({
      result: [
        { slot: 1, prioritizationFee: 5 },
        { slot: 2, prioritizationFee: 8 },
      ],
    });

    expect(await rpc.getRecentPriorityFees([ALLOWANCE_VAULT_PROGRAM_ADDRESS])).toEqual([5n, 8n]);
    expect(calls[0]?.params).toEqual([[ALLOWANCE_VAULT_PROGRAM_ADDRESS]]);
  });

  it('reads the latest blockhash with the slot it was read at', async () => {
    const blockhash = '4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM';
    const { rpc } = node({
      result: { context: { slot: 77 }, value: { blockhash, lastValidBlockHeight: 55 } },
    });

    expect(await rpc.getLatestBlockhash()).toEqual({
      blockhash,
      lastValidBlockHeight: 55n,
      contextSlot: 77n,
    });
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

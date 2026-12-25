import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeAnswerError } from '../../src/domain/errors.js';
import { eventData } from '../support/event-bytes.js';
import { FakeChain, PROGRAM } from '../support/fake-chain.js';
import { FakeNode, type Call } from '../support/fake-node.js';
import { newAddress, newSignature } from '../support/ids.js';
import { z } from 'zod';

afterEach(() => {
  vi.unstubAllGlobals();
});

const allowance = newAddress();

function setup() {
  const chain = new FakeChain();
  const node = new FakeNode(chain);
  const rpc = node.connect();
  const event = { programId: PROGRAM, data: eventData(allowance, newAddress(), 'Funded') };
  const sent = chain.send([allowance], [[event]]);
  return { chain, node, rpc, sent, event };
}

const record = z.record(z.string(), z.unknown());

/** Changes one method's `result`. */
const spoil = (node: FakeNode, method: string, change: (result: unknown) => unknown) => {
  node.answer = (call: Call, result) => (call.method === method ? change(result) : result);
};
/** The same, on top of an earlier change. */
const spoil2 = (node: FakeNode, method: string, change: (result: unknown) => unknown) => {
  const earlier = node.answer;
  node.answer = (call: Call, result) =>
    call.method === method ? change(result) : earlier(call, result);
};
const inMeta = (change: Record<string, unknown>) => (result: unknown) => {
  const tx = record.parse(result);
  return { ...tx, meta: { ...record.parse(tx['meta']), ...change } };
};

describe('the kit adapter', () => {
  it('asks only for what is finalized', async () => {
    const { rpc, node, sent } = setup();

    await rpc.getSignatures(allowance, { limit: 5 });
    await rpc.getTransaction(sent.signature);
    await rpc.getAccounts([allowance], {});

    // kit leaves `finalized` off the wire, as it is the node's default; anything else is sent.
    const commitments = node.calls.map(
      (call) => z.object({ commitment: z.string().optional() }).parse(call.params[1]).commitment,
    );
    expect(commitments).toEqual([undefined, undefined, undefined]);
  });

  it('gives a transaction with its loaded addresses resolved', async () => {
    const { rpc, chain, event } = setup();
    const sent = chain.send([allowance], [[event]], { loaded: [PROGRAM] });

    const tx = await rpc.getTransaction(sent.signature);

    expect(tx).toEqual({
      signature: sent.signature,
      slot: sent.slot,
      failed: false,
      inner: [{ outerIndex: 0, instructions: [event] }],
    });
  });

  it('passes a transaction that failed before it ran, which has no record of inner calls', async () => {
    const { chain, node, rpc } = setup();
    const sent = chain.send([newAddress()], [], { err: 'ProgramAccountNotFound' });
    node.answer = (_call, result) =>
      inMeta({ innerInstructions: null, loadedAddresses: undefined })(result);

    expect(await rpc.getTransaction(sent.signature)).toEqual({
      signature: sent.signature,
      slot: sent.slot,
      failed: true,
      inner: [],
    });
  });

  it('looks for a signature in the whole history, and says if it is finalized', async () => {
    const { node, rpc, sent } = setup();

    const { status } = await rpc.getSignatureStatus(sent.signature);

    expect(status).toEqual({ slot: sent.slot, finalized: true });
    expect(node.calls.at(-1)?.params[1]).toEqual({ searchTransactionHistory: true });
    for (const confirmationStatus of ['confirmed', 'processed', null]) {
      node.answer = () => ({
        context: { slot: 9 },
        value: [{ slot: 1, err: null, confirmationStatus }],
      });
      expect((await rpc.getSignatureStatus(sent.signature)).status?.finalized).toBe(false);
    }
  });

  it('refuses accounts from before the slot asked for', async () => {
    const { chain, node, rpc } = setup();

    await rpc.getAccounts([allowance], { minContextSlot: chain.slot });

    expect(node.calls.at(-1)?.params[1]).toMatchObject({ minContextSlot: Number(chain.slot) });
    await expect(rpc.getAccounts([allowance], { minContextSlot: chain.slot + 1n })).rejects.toThrow(
      NodeAnswerError,
    );
  });

  it('says which listed transactions failed', async () => {
    const { chain, rpc, sent } = setup();
    const failed = chain.send([allowance], [], { err: { InstructionError: [0, 'Custom'] } });

    expect(await rpc.getSignatures(allowance, { limit: 5 })).toEqual([
      { signature: failed.signature, slot: failed.slot, failed: true },
      { signature: sent.signature, slot: sent.slot, failed: false },
    ]);
  });

  it('gives `null` only when the node says it has none', async () => {
    const { rpc } = setup();

    expect(await rpc.getTransaction(newSignature())).toBeNull();
  });

  it.each([
    ['no answer', () => undefined],
    ['no meta', (r: unknown) => ({ ...record.parse(r), meta: null })],
    ['no inner instructions', inMeta({ innerInstructions: null })],
    ['no error field', inMeta({ err: undefined })],
    ['an error that is only `false`', inMeta({ err: false })],
    ['no loaded addresses', inMeta({ loadedAddresses: undefined })],
    [
      'a program index past the keys',
      inMeta({
        innerInstructions: [{ index: 0, instructions: [{ programIdIndex: 99, data: '' }] }],
      }),
    ],
    [
      'data that is not base58',
      inMeta({
        innerInstructions: [{ index: 0, instructions: [{ programIdIndex: 0, data: '0OIl' }] }],
      }),
    ],
    [
      'an outer index past the message',
      inMeta({ innerInstructions: [{ index: 7, instructions: [] }] }),
    ],
    [
      'another transaction',
      (r: unknown) => {
        const tx = record.parse(r);
        const transaction = record.parse(tx['transaction']);
        return { ...tx, transaction: { ...transaction, signatures: [newSignature()] } };
      },
    ],
  ])('refuses a transaction with %s', async (_name, change) => {
    const { rpc, node, sent } = setup();
    spoil(node, 'getTransaction', change);

    await expect(rpc.getTransaction(sent.signature)).rejects.toThrow(NodeAnswerError);
  });

  it.each([
    ['nothing', () => undefined],
    ['null', () => null],
    [
      'an entry that is not finalized',
      () => [{ signature: newSignature(), slot: 1, err: null, confirmationStatus: 'confirmed' }],
    ],
    [
      'an entry without a slot',
      () => [{ signature: newSignature(), err: null, confirmationStatus: 'finalized' }],
    ],
  ])('refuses a signature list of %s', async (_name, change) => {
    const { rpc, node } = setup();
    spoil(node, 'getSignaturesForAddress', change);

    await expect(rpc.getSignatures(allowance, { limit: 5 })).rejects.toThrow(NodeAnswerError);
  });

  it.each([
    ['fewer accounts than asked', { context: { slot: 1 }, value: [] }],
    ['an empty entry', { context: { slot: 1 }, value: [{}] }],
    ['no slot', { value: [null] }],
  ])('refuses %s', async (_name, result) => {
    const { rpc, node } = setup();
    spoil(node, 'getMultipleAccounts', () => result);

    await expect(rpc.getAccounts([allowance], {})).rejects.toThrow(NodeAnswerError);
  });

  it('refuses a status list with nothing in it', async () => {
    const { rpc, node, sent } = setup();
    spoil(node, 'getSignatureStatuses', () => ({ context: { slot: 1 }, value: [] }));

    await expect(rpc.getSignatureStatus(sent.signature)).rejects.toThrow(NodeAnswerError);
  });
});

describe('the kit adapter and odd answers', () => {
  it.each(['A', 'AA', 'AAA', 'AA==AAAA', 'A==='])('refuses account data %j', async (data) => {
    const { rpc, node } = setup();
    spoil(node, 'getMultipleAccounts', () => ({
      context: { slot: 1 },
      value: [{ owner: PROGRAM, data: [data, 'base64'] }],
    }));

    await expect(rpc.getAccounts([allowance], {})).rejects.toThrow(NodeAnswerError);
  });

  it.each(['', ' ', {}, 0, true, []])('refuses the error %j in both calls', async (err) => {
    const { rpc, node, sent } = setup();
    spoil(node, 'getSignaturesForAddress', () => [
      { signature: sent.signature, slot: 1, err, confirmationStatus: 'finalized' },
    ]);
    spoil2(node, 'getTransaction', inMeta({ err }));

    await expect(rpc.getSignatures(allowance, { limit: 5 })).rejects.toThrow(NodeAnswerError);
    await expect(rpc.getTransaction(sent.signature)).rejects.toThrow(NodeAnswerError);
  });
});

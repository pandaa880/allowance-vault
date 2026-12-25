import { address, createSolanaRpcFromTransport } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import { createFinalizedAccounts } from '../../src/index.js';

const CLAIM = address('Vote111111111111111111111111111111111111111');
const OWNER = address('Stake11111111111111111111111111111111111111');

function node(slot: number, value: unknown) {
  const asked: unknown[] = [];
  const rpc = createSolanaRpcFromTransport(async <TResponse>({ payload }: { payload: unknown }) => {
    asked.push(payload);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the transport's answer is what is under test
    return { jsonrpc: '2.0', id: '1', result: { context: { slot }, value } } as TResponse;
  });
  return { asked, accounts: createFinalizedAccounts(rpc) };
}

describe('createFinalizedAccounts', () => {
  it('asks for finalized accounts only, from no older than the slot given', async () => {
    const test = node(8, [{ owner: OWNER, data: ['AQID', 'base64'] }, null]);

    const answer = await test.accounts.read([CLAIM, OWNER], { minContextSlot: 7n });

    // kit leaves out `commitment: finalized`, the node's default. Anything lower would be sent.
    expect(test.asked).toHaveLength(1);
    expect(test.asked[0]).toMatchObject({
      method: 'getMultipleAccounts',
      params: [[CLAIM, OWNER], { encoding: 'base64', minContextSlot: 7n }],
    });
    expect(test.asked[0]).not.toHaveProperty(['params', 1, 'commitment']);
    expect(answer).toEqual({
      slot: 8n,
      accounts: [{ owner: OWNER, data: new Uint8Array([1, 2, 3]) }, null],
    });
  });

  it.each([
    ['an older slot', 6, [null]],
    ['fewer accounts than asked', 8, []],
    ['a missing account field', 8, [{ owner: OWNER }]],
    ['no value', 8, undefined],
  ])('takes %s as no answer', async (_what, slot, value) => {
    const test = node(slot, value);

    await expect(test.accounts.read([CLAIM], { minContextSlot: 7n })).rejects.toThrow(
      /slot|account|expected|invalid/i,
    );
  });
});

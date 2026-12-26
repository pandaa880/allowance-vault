import { findTokenAccountAddress, type PrepareRpc } from '@allowance-vault/client';
import {
  assertIsFullySignedTransaction,
  blockhash,
  getTransactionDecoder,
  type Address,
} from '@solana/kit';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { give, sponsorLimits, type AccountExists } from '../src/index.js';
import { readTransaction } from '../src/domain/read-transaction.js';
import { createWorld, type World } from './support/vault-instructions.js';

const limits = { maxPriorityFeeLamports: 1_000n, gift: { lamports: 5n, tokens: 7n } };

let world: World;
beforeAll(async () => {
  world = await createWorld();
});

const node = (error: unknown = null) => ({
  simulate: vi.fn<PrepareRpc['simulate']>(async () => ({ unitsConsumed: 1_000n, error, logs: [] })),
  getRecentPriorityFees: async (): Promise<bigint[]> => [],
  getLatestBlockhash: async () => ({
    blockhash: blockhash('4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM'),
    lastValidBlockHeight: 100n,
    contextSlot: 9n,
  }),
});

const ask = (
  receiver: Address,
  rpc: PrepareRpc = node(),
  accountExists: AccountExists = async () => false,
) =>
  give(
    {
      sponsor: world.sponsor,
      mintAuthority: world.guardian,
      mint: world.mint,
      limits,
      rpc,
      accountExists,
    },
    receiver,
  );

const noAnswer = () => Promise.reject(new Error('no answer'));

describe('the gift', () => {
  it('is signed by both our keys and says how long it lives', async () => {
    const gift = await ask(world.sender.address);
    if (!gift.ok) throw new Error(gift.reason);
    expect(gift).toMatchObject({ lastValidBlockHeight: 100n, blockhashSlot: 9n });
    const transaction = getTransactionDecoder().decode(gift.wire);
    assertIsFullySignedTransaction(transaction);
    expect(Object.keys(transaction.signatures).toSorted()).toEqual(
      [world.sponsor.address, world.guardian.address].toSorted(),
    );
  });

  it('opens the token account in the way that fails when it exists', async () => {
    const gift = await ask(world.sender.address);
    if (!gift.ok) throw new Error(gift.reason);
    const { instructions } = readTransaction(gift.wire);
    expect(instructions[2]?.data).toEqual(new Uint8Array([0]));
  });
});

describe('no gift', () => {
  it('for an address without a key, or for ourselves', async () => {
    const offCurve = await findTokenAccountAddress(world.sender.address, world.mint);
    const rpc = node();
    for (const receiver of [offCurve, world.sponsor.address, world.guardian.address]) {
      expect(await ask(receiver, rpc)).toEqual({ ok: false, reason: 'not_a_wallet' });
    }
    expect(rpc.simulate).not.toHaveBeenCalled();
  });

  it('for somebody who has the token account', async () => {
    const exists = vi.fn<AccountExists>(async () => true);
    const refused = { ok: false, reason: 'already_given' };
    expect(await ask(world.sender.address, node(), exists)).toEqual(refused);
    const account = await findTokenAccountAddress(world.sender.address, world.mint);
    expect(exists).toHaveBeenCalledWith(account, undefined);
  });

  it('that would fail, or when the node does not answer', async () => {
    const refused = { ok: false, reason: 'would_fail' };
    expect(await ask(world.sender.address, node('InsufficientFundsForFee'))).toEqual(refused);
    await expect(ask(world.sender.address, node(), noAnswer)).rejects.toThrow('no answer');
  });
});

describe('the limits', () => {
  it('refuse a typing mistake that could empty the key', () => {
    const wrong = [
      { ...limits, maxPriorityFeeLamports: 100_001n },
      { ...limits, maxPriorityFeeLamports: -1n },
      { ...limits, gift: { ...limits.gift, lamports: 50_000_001n } },
      { ...limits, gift: { ...limits.gift, tokens: 0n } },
      { ...limits, gift: { ...limits.gift, tokens: 10_000_000_001n } },
      { ...limits, extra: 1n },
    ];
    expect(sponsorLimits.parse(limits)).toEqual(limits);
    expect(wrong.filter((value) => sponsorLimits.safeParse(value).success)).toEqual([]);
  });
});

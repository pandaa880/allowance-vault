import {
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  findTokenAccountAddress,
  TOKEN_PROGRAM_ADDRESS,
  type PrepareRpc,
} from '@allowance-vault/client';
import {
  assertIsFullySignedTransaction,
  blockhash,
  getTransactionDecoder,
  type Address,
} from '@solana/kit';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { give, sponsorLimits, type AccountExists } from '../src/index.js';
import { priorityFeeLamports } from '../src/domain/priority-fee.js';
import { readTransaction } from '../src/domain/read-transaction.js';
import { createWorld, SYSTEM_PROGRAM, type World } from './support/vault-instructions.js';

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

  it('opens the account so that a second time fails, and sends the set amounts there', async () => {
    const gift = await ask(world.sender.address);
    if (!gift.ok) throw new Error(gift.reason);
    const { instructions } = readTransaction(gift.wire);
    const { sponsor, sender, guardian: mintAuthority, mint } = world;
    const account = await findTokenAccountAddress(sender.address, mint);
    // After the two for the compute budget.
    expect(instructions.slice(2)).toEqual([
      {
        program: ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
        accounts: [
          sponsor.address,
          account,
          sender.address,
          mint,
          SYSTEM_PROGRAM,
          TOKEN_PROGRAM_ADDRESS,
        ],
        data: new Uint8Array([0]),
      },
      {
        program: SYSTEM_PROGRAM,
        accounts: [sponsor.address, sender.address],
        data: new Uint8Array([2, 0, 0, 0, 5, 0, 0, 0, 0, 0, 0, 0]),
      },
      {
        program: TOKEN_PROGRAM_ADDRESS,
        accounts: [mint, account, mintAuthority.address],
        data: new Uint8Array([7, 7, 0, 0, 0, 0, 0, 0, 0]),
      },
    ]);
  });

  it('keeps the priority fee under the cap when the network is busy', async () => {
    const busy = { ...node(), getRecentPriorityFees: async () => [10n ** 12n] };
    const gift = await ask(world.sender.address, busy);
    if (!gift.ok) throw new Error(gift.reason);
    const fee = priorityFeeLamports(readTransaction(gift.wire).instructions);
    expect(fee).toBeGreaterThan(0n);
    expect(fee).toBeLessThanOrEqual(limits.maxPriorityFeeLamports);
  });
});

describe('no gift', () => {
  it('for an address without a key, or for ourselves', async () => {
    const offCurve = await findTokenAccountAddress(world.sender.address, world.mint);
    const rpc = node();
    for (const receiver of [offCurve, world.sponsor.address, world.guardian.address, world.mint]) {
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
  it('are checked again where the money leaves', async () => {
    const lamports = 5_000_000_000n;
    const wrong = { ...limits, gift: { ...limits.gift, lamports } };
    const { sponsor, guardian: mintAuthority, mint, sender } = world;
    const input = { sponsor, mintAuthority, mint, rpc: node(), accountExists: async () => false };
    await expect(give({ ...input, limits: wrong }, sender.address)).rejects.toThrow('Too big');
  });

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

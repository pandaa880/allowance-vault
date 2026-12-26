// The sponsor against the built program and a real node: what it pays, to the lamport.
import * as vault from '@allowance-vault/client';
import {
  addSignersToTransactionMessage,
  airdropFactory,
  blockhash,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  generateKeyPairSigner,
  getBase64Decoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  lamports,
  partiallySignTransactionMessageWithSigners,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Base64EncodedWireTransaction,
  type Instruction,
  type KeyPairSigner,
  type ReadonlyUint8Array,
  type Rpc,
  type SolanaRpcApi,
} from '@solana/kit';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  startValidator,
  type LocalValidator,
} from '../../../client/test/validator/local-validator.js';
import { createMint } from '../../../client/test/validator/token-instructions.js';
import {
  assertCluster,
  coSign,
  createAccountExists,
  createSimulate,
  give,
  WrongClusterError,
} from '../../src/index.js';
import { createWorld, type World } from '../support/vault-instructions.js';

const SOL = 1_000_000_000n;
const SIGNATURE_FEE = 5_000n;
const limits = {
  maxPriorityFeeLamports: 10_000n,
  gift: { lamports: 30_000_000n, tokens: 1_000_000_000n },
};

let world: World;
let mintAuthority: KeyPairSigner;
let validator: LocalValidator;
let rpc: Rpc<SolanaRpcApi>;
let cluster: ReturnType<typeof vault.createClusterRpc>;

const rent = (bytes: bigint) => rpc.getMinimumBalanceForRentExemption(bytes).send();

const balance = async (account: Address): Promise<bigint> =>
  (await rpc.getBalance(account, { commitment: 'confirmed' }).send()).value;

const tokens = async (owner: Address): Promise<bigint> => {
  const account = await vault.findTokenAccountAddress(owner, world.mint);
  const { value } = await rpc.getTokenAccountBalance(account, { commitment: 'confirmed' }).send();
  return BigInt(value.amount);
};

/** Sends as a browser would and waits until the transaction is on chain, failed or not. */
async function send(wire: ReadonlyUint8Array, skipPreflight = false) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the brand says base64
  const encoded = getBase64Decoder().decode(wire) as Base64EncodedWireTransaction;
  await rpc
    .sendTransaction(encoded, {
      encoding: 'base64',
      preflightCommitment: 'confirmed',
      skipPreflight,
    })
    .send();
  const signature = getSignatureFromTransaction(getTransactionDecoder().decode(wire));
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const found = await rpc
      .getTransaction(signature, {
        commitment: 'confirmed',
        encoding: 'base64',
        maxSupportedTransactionVersion: 0,
      })
      .send();
    if (found?.meta) return { ok: found.meta.err === null, fee: found.meta.fee };
    await sleep(250);
  }
  throw new Error('the transaction was not seen');
}

const giveTo = (receiver: Address) =>
  give(
    {
      sponsor: world.sponsor,
      mintAuthority,
      mint: world.mint,
      limits,
      rpc: cluster,
      accountExists: createAccountExists(rpc),
    },
    receiver,
  );

async function prepared(instructions: ReadonlyArray<Instruction>) {
  const result = await vault.prepare({
    rpc: cluster,
    feePayer: world.sponsor.address,
    instructions,
    maxPriorityFeeLamports: limits.maxPriorityFeeLamports,
  });
  if (!result.ok) throw new Error(JSON.stringify(result.failure));
  return result;
}

type Message = Awaited<ReturnType<typeof prepared>>['message'];

const signedBy = async (message: Message, signer: KeyPairSigner) =>
  getTransactionEncoder().encode(
    await partiallySignTransactionMessageWithSigners(
      addSignersToTransactionMessage([signer], message),
    ),
  );

const askSponsor = (wire: ReadonlyUint8Array) =>
  coSign(
    {
      sponsor: world.sponsor,
      rules: { ...limits, mint: world.mint },
      simulate: createSimulate(rpc),
    },
    wire,
  );

/** The whole way: prepare, the person signs, the sponsor signs, send. */
async function sponsored(signer: KeyPairSigner, instructions: ReadonlyArray<Instruction>) {
  const { message, priorityFeeLamports } = await prepared(instructions);
  const answer = await askSponsor(await signedBy(message, signer));
  if (!answer.ok) throw new Error(answer.reason);
  return { sent: await send(answer.wire), expected: 2n * SIGNATURE_FEE + priorityFeeLamports };
}

beforeAll(async () => {
  [world, mintAuthority] = await Promise.all([createWorld(), generateKeyPairSigner()]);
  validator = await startValidator(vault.ALLOWANCE_VAULT_PROGRAM_ADDRESS, mintAuthority.address);
  rpc = createSolanaRpc(validator.url);
  cluster = vault.createClusterRpc(rpc);
  const url = validator.url.replace('http', 'ws').replace(/\d+$/, (port) => `${Number(port) + 1}`);
  const airdrop = airdropFactory({ rpc, rpcSubscriptions: createSolanaRpcSubscriptions(url) });
  await Promise.all(
    [world.sponsor, mintAuthority].map((signer) =>
      airdrop({
        commitment: 'confirmed',
        lamports: lamports(SOL),
        recipientAddress: signer.address,
      }),
    ),
  );
  const setUp = await vault.prepare({
    rpc: cluster,
    feePayer: mintAuthority.address,
    instructions: [
      ...createMint(mintAuthority, world.mintSigner, await rent(82n)),
      await vault.getCreateConfigInstructionAsync({
        authority: mintAuthority,
        config: await vault.findConfigAddress(),
        programData: await vault.findProgramDataAddress(),
        eventAuthority: await vault.findEventAuthorityAddress(),
        program: vault.ALLOWANCE_VAULT_PROGRAM_ADDRESS,
        pauseAuthority: mintAuthority.address,
      }),
    ],
    maxPriorityFeeLamports: 0n,
  });
  if (!setUp.ok) throw new Error(JSON.stringify(setUp.failure));
  const signers = [mintAuthority, world.mintSigner];
  const signed = await signTransactionMessageWithSigners(
    addSignersToTransactionMessage(signers, setUp.message),
  );
  const { ok } = await send(getTransactionEncoder().encode(signed));
  if (!ok) throw new Error('setting up the mint failed');
});

afterAll(async () => {
  await validator?.stop();
});

describe('the gift', () => {
  it('signed twice, as two different transactions, lands once', async () => {
    const before = await balance(world.sponsor.address);
    const first = await giveTo(world.sender.address);
    const { value: old } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
    await expect
      .poll(async () => (await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send()).value)
      .not.toEqual(old);
    const second = await giveTo(world.sender.address);
    if (!first.ok || !second.ok) throw new Error('both should be signed');
    expect(second.wire).not.toEqual(first.wire);

    const landed = await send(first.wire);
    const refused = await send(second.wire, true);
    expect([landed.ok, refused.ok]).toEqual([true, false]);
    expect(await balance(world.sender.address)).toBe(limits.gift.lamports);
    expect(await tokens(world.sender.address)).toBe(limits.gift.tokens);
    const spent = before - (await balance(world.sponsor.address));
    expect(spent).toBe(limits.gift.lamports + (await rent(165n)) + landed.fee + refused.fee);
  });

  it('is refused once it is there', async () => {
    expect(await giveTo(world.sender.address)).toEqual({ ok: false, reason: 'already_given' });
  });
});

describe('the sponsor pays the fee and nothing else', () => {
  it('for a whole allowance, from a key that had nothing before the gift', async () => {
    const before = await balance(world.sponsor.address);
    const { sent, expected } = await sponsored(world.sender, [
      await world.openTokenAccount(),
      await world.createAllowance(30n * 24n * 3600n),
      ...(await Promise.all([0, 1, 2, 3].map((number) => world.addRoute(number)))),
      await world.fund(),
    ]);
    expect(sent).toEqual({ ok: true, fee: expected });
    expect(before - (await balance(world.sponsor.address))).toBe(expected);

    // A queued change needs at most the rent of 200 bytes, and the wallet its own minimum.
    const needed = (await rent(200n)) + (await rent(0n));
    expect(await balance(world.sender.address)).toBeGreaterThan(needed);
  });

  it('for a request by a family member who has no SOL', async () => {
    expect(await balance(world.family.address)).toBe(0n);
    const before = await balance(world.sponsor.address);
    const { sent, expected } = await sponsored(world.family, [await world.requestClaim()]);
    expect(sent).toEqual({ ok: true, fee: expected });
    expect(before - (await balance(world.sponsor.address))).toBe(expected);
    expect(await tokens(world.family.address)).toBe(50_000_000n);
  });
});

describe('the node says no', () => {
  it('to a transaction that would fail on chain', async () => {
    // The claim exists already.
    const again = await vault.prepare({
      rpc: {
        ...cluster,
        simulate: async () => ({ unitsConsumed: 200_000n, error: null, logs: [] }),
      },
      feePayer: world.sponsor.address,
      instructions: [await world.requestClaim()],
      maxPriorityFeeLamports: 0n,
    });
    if (!again.ok) throw new Error('the test replaces the first simulation');
    const wire = await signedBy(again.message, world.family);
    expect(await askSponsor(wire)).toEqual({ ok: false, reason: 'would_fail' });
  });

  it('to a blockhash it does not know, from another cluster or long ago', async () => {
    const { message } = await prepared([await world.fund()]);
    const foreign = setTransactionMessageLifetimeUsingBlockhash(
      {
        blockhash: blockhash('4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM'),
        lastValidBlockHeight: 1_000_000n,
      },
      message,
    );
    const known = await askSponsor(await signedBy(message, world.sender));
    expect(known.ok).toBe(true);
    const refused = await askSponsor(await signedBy(foreign, world.sender));
    expect(refused).toEqual({ ok: false, reason: 'would_fail' });
  });

  it('to being used as devnet', async () => {
    await expect(assertCluster(rpc)).rejects.toThrow(WrongClusterError);
    await assertCluster(rpc, await rpc.getGenesisHash().send());
  });
});

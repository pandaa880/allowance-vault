// The client and `land` against the built program on a local validator. Local only.
import { setTimeout as sleep } from 'node:timers/promises';
import {
  addSignersToTransactionMessage,
  airdropFactory,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  assertIsTransactionWithBlockhashLifetime,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  lamports,
  signTransactionMessageWithSigners,
  type Rpc,
  type SolanaRpcApi,
  type Address,
  type Instruction,
  type TransactionSigner,
} from '@solana/kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as vault from '../../src/index.js';
import { InMemoryRecordStore } from '../../src/testing/in-memory-record-store.js';
import { startValidator, type LocalValidator } from './local-validator.js';
import { createMint, createTokenAccount, mintTo, transferSol } from './token-instructions.js';

const USDC = 1_000_000n;
const CAP = 500n * USDC;
const THRESHOLD = 200n * USDC;
const FUNDED = 300n * USDC;
const CLAIMED = 120n * USDC;
const WITHDRAWN = 100n * USDC;
const LEFT = FUNDED - CLAIMED - WITHDRAWN;
const SOL = 1_000_000_000n;
const MAX_PRIORITY_FEE = 10_000n;
const ALLOWANCE_ID = 7n;
const program = vault.ALLOWANCE_VAULT_PROGRAM_ADDRESS;

/** Throwaway keys, made for this run only. `relayer` pays every fee. */
const [authority, relayer, sender, spender, attester, mint, stranger] = await Promise.all([
  generateKeyPairSigner(),
  generateKeyPairSigner(),
  generateKeyPairSigner(),
  generateKeyPairSigner(),
  generateKeyPairSigner(),
  generateKeyPairSigner(),
  generateKeyPairSigner(),
]);

let validator: LocalValidator;
let rpc: Rpc<SolanaRpcApi>;
let cluster: ReturnType<typeof vault.createClusterRpc>;
const store = new InMemoryRecordStore();

async function sign(instructions: ReadonlyArray<Instruction>, feePayer: TransactionSigner) {
  const prepared = await vault.prepare({
    rpc: cluster,
    feePayer: feePayer.address,
    instructions,
    maxPriorityFeeLamports: MAX_PRIORITY_FEE,
  });
  if (!prepared.ok) throw new Error(JSON.stringify(prepared.failure));
  return signTransactionMessageWithSigners(
    addSignersToTransactionMessage([feePayer], prepared.message),
  );
}

const land = async (transaction: vault.SignedTransaction) =>
  vault.land(transaction, store, cluster, vault.systemClock);

async function send(...instructions: Instruction[]): Promise<void> {
  const outcome = await land(await sign(instructions, relayer));
  expect(outcome).toMatchObject({ outcome: 'landed' });
}

async function tokens(owner: Address): Promise<bigint> {
  const account = await vault.findTokenAccountAddress(owner, mint.address);
  return balanceOf(account);
}

async function balanceOf(account: Address): Promise<bigint> {
  const { value } = await rpc.getTokenAccountBalance(account).send();
  return BigInt(value.amount);
}

/** The accounts every instruction about this allowance names. */
async function addresses() {
  const allowance = await vault.findAllowanceAddress(sender.address, ALLOWANCE_ID);
  return {
    allowance,
    vaultAccount: await vault.findVaultAddress(allowance),
    route: await vault.findRouteAddress(allowance, 0),
    claim: await vault.findClaimAddress(allowance, 0n),
    eventAuthority: await vault.findEventAuthorityAddress(),
    partnerAccount: await vault.findTokenAccountAddress(attester.address, mint.address),
    senderAccount: await vault.findTokenAccountAddress(sender.address, mint.address),
  };
}
let at: Awaited<ReturnType<typeof addresses>>;

async function requestClaim(number: bigint, amount: bigint) {
  return vault.getRequestClaimInstructionAsync({
    requester: spender,
    allowance: at.allowance,
    route: at.route,
    claim: await vault.findClaimAddress(at.allowance, number),
    mint: mint.address,
    destination: at.partnerAccount,
    eventAuthority: at.eventAuthority,
    program,
    number,
    amount,
    billerHash: new Uint8Array(32).fill(9),
  });
}

async function withdraw(amount: bigint) {
  return vault.getWithdrawInstructionAsync({
    sender,
    allowance: at.allowance,
    mint: mint.address,
    withdrawalWallet: sender.address,
    destination: at.senderAccount,
    eventAuthority: at.eventAuthority,
    program,
    amount,
  });
}

/** Signed now and never sent: by the end of the flow its blockhash has run out. */
let neverSent: Awaited<ReturnType<typeof sign>>;

beforeAll(async () => {
  validator = await startValidator(program, authority.address);
  rpc = createSolanaRpc(validator.url);
  cluster = vault.createClusterRpc(rpc);
  at = await addresses();
  const url = validator.url.replace('http', 'ws').replace(/\d+$/, (port) => `${Number(port) + 1}`);
  const airdrop = airdropFactory({ rpc, rpcSubscriptions: createSolanaRpcSubscriptions(url) });
  await Promise.all(
    [authority, relayer, sender].map((signer) =>
      airdrop({
        commitment: 'finalized',
        lamports: lamports(10n * SOL),
        recipientAddress: signer.address,
      }),
    ),
  );
});

afterAll(async () => {
  await validator?.stop();
});

describe('the client on a local validator', () => {
  it('sets up a mint and the token accounts', async () => {
    neverSent = await sign([transferSol(relayer, stranger.address, SOL)], relayer);
    const rent = await rpc.getMinimumBalanceForRentExemption(82n).send();
    await send(...createMint(relayer, mint, rent));
    await send(
      await createTokenAccount(relayer, sender.address, mint.address),
      await createTokenAccount(relayer, attester.address, mint.address),
      mintTo(relayer, mint.address, at.senderAccount, FUNDED),
    );

    expect(await tokens(sender.address)).toBe(FUNDED);
  });

  it('creates the config, which only the upgrade authority can', async () => {
    const config = await vault.findConfigAddress();
    const existing = await rpc.getAccountInfo(config, { encoding: 'base64' }).send();
    if (existing.value === null) {
      await send(
        await vault.getCreateConfigInstructionAsync({
          authority,
          config,
          programData: await vault.findProgramDataAddress(),
          eventAuthority: at.eventAuthority,
          program,
          pauseAuthority: authority.address,
        }),
      );
    }

    const created = await vault.fetchConfig(rpc, config);
    expect(created.data.pauseAuthority).toBe(authority.address);
  });

  it('creates an allowance with a partner route', async () => {
    await send(
      await vault.getCreateAllowanceInstructionAsync({
        sender,
        mint: mint.address,
        allowance: at.allowance,
        eventAuthority: at.eventAuthority,
        program,
        id: ALLOWANCE_ID,
        spender: spender.address,
        guardian: null,
        withdrawalWallet: sender.address,
        cap: CAP,
        threshold: THRESHOLD,
        periodAnchor: BigInt(Math.floor(Date.now() / 1000) - 3600),
        periodLength: BigInt(30 * 24 * 60 * 60),
        rentLamports: SOL / 10n,
      }),
    );
    await send(
      await vault.getAddInitialRouteInstructionAsync({
        sender,
        allowance: at.allowance,
        destination: at.partnerAccount,
        route: at.route,
        eventAuthority: at.eventAuthority,
        program,
        args: { kind: vault.RouteKind.AdBankWire, attester: attester.address },
      }),
    );

    const { data } = await vault.fetchAllowance(rpc, at.allowance);
    expect(data).toMatchObject({ sender: sender.address, cap: CAP, nextRoute: 1 });
    const rentReserve = await vault.findRentReserveAddress(at.allowance);
    expect((await rpc.getBalance(rentReserve).send()).value).toBe(SOL / 10n);
  });

  it('funds the vault', async () => {
    await send(
      await vault.getFundInstructionAsync({
        funder: sender,
        allowance: at.allowance,
        mint: mint.address,
        source: at.senderAccount,
        eventAuthority: at.eventAuthority,
        program,
        amount: FUNDED,
      }),
    );

    expect(await balanceOf(at.vaultAccount)).toBe(FUNDED);
    expect(await tokens(sender.address)).toBe(0n);
  });

  it('is told the named error when the program refuses', async () => {
    const refused = await vault.prepare({
      rpc: cluster,
      feePayer: relayer.address,
      instructions: [await requestClaim(0n, CAP + 1n)],
      maxPriorityFeeLamports: MAX_PRIORITY_FEE,
    });

    expect(refused).toMatchObject({
      ok: false,
      failure: { kind: 'program', name: 'CapExceeded' },
    });
  });

  it('requests a claim, which moves no money yet', async () => {
    await send(await requestClaim(0n, CLAIMED));

    const { data } = await vault.fetchClaim(rpc, at.claim);
    expect(data).toMatchObject({ state: vault.ClaimState.Approved, amount: CLAIMED });
    expect(await balanceOf(at.vaultAccount)).toBe(FUNDED);
    // The spender paid nothing and holds nothing.
    expect((await rpc.getBalance(spender.address).send()).value).toBe(0n);
  });

  it('lets the partner capture and confirm it', async () => {
    await send(
      await vault.getCaptureClaimInstructionAsync({
        attester,
        allowance: at.allowance,
        route: at.route,
        claim: at.claim,
        mint: mint.address,
        destination: at.partnerAccount,
        eventAuthority: at.eventAuthority,
        program,
        amount: CLAIMED,
      }),
    );
    expect(await balanceOf(at.vaultAccount)).toBe(FUNDED - CLAIMED);
    expect(await tokens(attester.address)).toBe(CLAIMED);

    await send(
      vault.getConfirmPayoutInstruction({
        attester,
        route: at.route,
        claim: at.claim,
        eventAuthority: at.eventAuthority,
        program,
        receiptHash: new Uint8Array(32).fill(4),
      }),
    );
    const { data } = await vault.fetchClaim(rpc, at.claim);
    expect(data.state).toBe(vault.ClaimState.PartnerConfirmed);
  });

  it('withdraws, and is `rejected` when a second withdrawal no longer fits', async () => {
    // Both are signed while the vault still covers them.
    const first = await sign([await withdraw(WITHDRAWN)], relayer);
    const second = await sign([await withdraw(FUNDED - CLAIMED)], relayer);

    expect(await land(first)).toMatchObject({ outcome: 'landed' });
    expect(await land(second)).toMatchObject({
      outcome: 'rejected',
      failure: { kind: 'program', name: 'InsufficientVaultBalance' },
    });
    expect(await balanceOf(at.vaultAccount)).toBe(LEFT);
    expect(await tokens(sender.address)).toBe(WITHDRAWN);
  });

  it('calls a transaction with an old blockhash `expired`', async () => {
    assertIsTransactionWithBlockhashLifetime(neverSent);
    const { lastValidBlockHeight } = neverSent.lifetimeConstraint;
    const height = async () =>
      (await rpc.getEpochInfo({ commitment: 'finalized' }).send()).blockHeight;
    while ((await height()) <= lastValidBlockHeight) await sleep(1000);

    // As after a crash between recording and sending.
    const record = {
      signature: getSignatureFromTransaction(neverSent),
      wireTransaction: getBase64EncodedWireTransaction(neverSent),
      lastValidBlockHeight,
    };
    const outcome = await vault.resume(record, cluster, vault.systemClock);

    expect(outcome).toEqual({ outcome: 'expired', signature: record.signature });
    expect((await rpc.getBalance(stranger.address).send()).value).toBe(0n);
  });
});

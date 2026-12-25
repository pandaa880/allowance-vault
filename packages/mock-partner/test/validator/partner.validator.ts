// The partner against the built program on a local validator. Local only, never a real cluster.
import * as vault from '@allowance-vault/client';
import { InMemoryRecordStore } from '@allowance-vault/client/testing';
import {
  addSignersToTransactionMessage,
  airdropFactory,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  generateKeyPairSigner,
  lamports,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type Rpc,
  type SolanaRpcApi,
} from '@solana/kit';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  startValidator,
  type LocalValidator,
} from '../../../client/test/validator/local-validator.js';
import {
  createMint,
  createTokenAccount,
  mintTo,
} from '../../../client/test/validator/token-instructions.js';
import {
  createFinalizedAccounts,
  createMockPartner,
  payoutSchema,
  type MockPartnerHandle,
  type NewPayoutOutcome,
} from '../../src/index.js';
import { createQuoteId, postPayout, readAs } from '../support/requests.js';

const USDC = 1_000_000n;
const SOL = 1_000_000_000n;
const FUNDED = 600n * USDC;
const AMOUNT = 120n * USDC;
const ID = 21n;
const DETAILS = 'upi:amma@okbank';
const program = vault.ALLOWANCE_VAULT_PROGRAM_ADDRESS;

/** Throwaway keys, made for this run only. */
const [authority, relayer, sender, spender, attester, mint, stranger, partnerFees] =
  await Promise.all([
    generateKeyPairSigner(),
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

const token = (owner: Address) => vault.findTokenAccountAddress(owner, mint.address);

async function addresses() {
  const allowance = await vault.findAllowanceAddress(sender.address, ID);
  return {
    allowance,
    vaultAccount: await vault.findVaultAddress(allowance),
    route: await vault.findRouteAddress(allowance, 0),
    foreignRoute: await vault.findRouteAddress(allowance, 1),
    eventAuthority: await vault.findEventAuthorityAddress(),
    senderAccount: await token(sender.address),
    partnerAccount: await token(attester.address),
    strangerAccount: await token(stranger.address),
  };
}
let at: Awaited<ReturnType<typeof addresses>>;

async function send(...instructions: Instruction[]): Promise<void> {
  const prepared = await vault.prepare({
    rpc: cluster,
    feePayer: relayer.address,
    instructions,
    maxPriorityFeeLamports: 10_000n,
  });
  if (!prepared.ok) throw new Error(JSON.stringify(prepared.failure));
  const transaction = await signTransactionMessageWithSigners(
    addSignersToTransactionMessage([relayer], prepared.message),
  );
  const signed = { transaction, blockhashSlot: prepared.blockhashSlot };
  const outcome = await vault.land(signed, store, cluster, vault.systemClock);
  expect(outcome).toMatchObject({ outcome: 'landed' });
}

async function balanceOf(account: Address): Promise<bigint> {
  const { value } = await rpc.getTokenAccountBalance(account).send();
  return BigInt(value.amount);
}

const common = () => ({ eventAuthority: at.eventAuthority, program });

async function createConfig(): Promise<void> {
  await send(
    await vault.getCreateConfigInstructionAsync({
      authority,
      config: await vault.findConfigAddress(),
      programData: await vault.findProgramDataAddress(),
      pauseAuthority: authority.address,
      ...common(),
    }),
  );
}

async function createAllowance(): Promise<void> {
  const partnerRoute = async (route: Address, destination: Address) =>
    vault.getAddInitialRouteInstructionAsync({
      sender,
      allowance: at.allowance,
      destination,
      route,
      args: { kind: vault.RouteKind.AdBankWire, attester: attester.address },
      ...common(),
    });
  await send(
    await vault.getCreateAllowanceInstructionAsync({
      sender,
      mint: mint.address,
      allowance: at.allowance,
      id: ID,
      spender: spender.address,
      guardian: null,
      withdrawalWallet: sender.address,
      cap: 500n * USDC,
      threshold: 200n * USDC,
      periodAnchor: BigInt(Math.floor(Date.now() / 1000) - 3600),
      periodLength: BigInt(30 * 24 * 60 * 60),
      rentLamports: SOL / 10n,
      ...common(),
    }),
    await partnerRoute(at.route, at.partnerAccount),
    // Our attester, but somebody else's account: a stranger can write any pair into a route.
    await partnerRoute(at.foreignRoute, at.strangerAccount),
  );
  await send(
    await vault.getFundInstructionAsync({
      funder: sender,
      allowance: at.allowance,
      mint: mint.address,
      source: at.senderAccount,
      amount: FUNDED,
      ...common(),
    }),
  );
}

/** A claim as the family's wallet would ask it. Returns what the pay call needs. */
async function requestClaim(number: bigint, route: Address, destination: Address) {
  const claim = await vault.findClaimAddress(at.allowance, number);
  const salt = crypto.getRandomValues(new Uint8Array(32));
  await send(
    await vault.getRequestClaimInstructionAsync({
      requester: spender,
      allowance: at.allowance,
      route,
      claim,
      mint: mint.address,
      destination,
      number,
      amount: AMOUNT,
      billerHash: await vault.billerHash(salt, DETAILS),
      ...common(),
    }),
  );
  return { claim, saltHex: Buffer.from(salt).toString('hex') };
}

function startPartner(outcome: NewPayoutOutcome): MockPartnerHandle {
  return createMockPartner({
    mode: 'strong',
    outcome,
    chain: {
      rpc: cluster,
      accounts: createFinalizedAccounts(rpc),
      attester,
      // Apart from the attester, which then needs no SOL.
      feePayer: partnerFees,
      settlement: at.partnerAccount,
      mints: new Set([mint.address]),
    },
  });
}

const payCall = async (
  partner: MockPartnerHandle,
  { claim, saltHex }: { claim: Address; saltHex: string },
) =>
  postPayout(
    partner.app,
    {
      amount: String(AMOUNT),
      currency: 'USDC',
      reference: claim,
      metadata: { claimId: claim },
      quoteId: await createQuoteId(partner.app, { sourceAmount: String(AMOUNT) }),
      payee: { details: DETAILS, saltHex },
    },
    `key-${claim}`,
  );

const statusOf = async (partner: MockPartnerHandle, id: string) =>
  (await partner.store.findPayoutById(id))?.status;

async function tickUntil(
  partner: MockPartnerHandle,
  claim: Address,
  wanted: vault.ClaimState,
): Promise<void> {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    await partner.claims?.tick();
    if ((await vault.fetchClaim(rpc, claim)).data.state === wanted) return;
    await sleep(500);
  }
  throw new Error(`the claim did not reach state ${wanted}`);
}

beforeAll(async () => {
  validator = await startValidator(program, authority.address);
  rpc = createSolanaRpc(validator.url);
  cluster = vault.createClusterRpc(rpc);
  at = await addresses();
  const url = validator.url.replace('http', 'ws').replace(/\d+$/, (port) => `${Number(port) + 1}`);
  const airdrop = airdropFactory({ rpc, rpcSubscriptions: createSolanaRpcSubscriptions(url) });
  await Promise.all(
    [authority, relayer, sender, partnerFees].map((signer) =>
      airdrop({
        commitment: 'finalized',
        lamports: lamports(10n * SOL),
        recipientAddress: signer.address,
      }),
    ),
  );
  const mintAndTokens = async () => {
    const rent = await rpc.getMinimumBalanceForRentExemption(82n).send();
    await send(...createMint(relayer, mint, rent));
    await send(
      await createTokenAccount(relayer, sender.address, mint.address),
      await createTokenAccount(relayer, attester.address, mint.address),
      await createTokenAccount(relayer, stranger.address, mint.address),
      mintTo(relayer, mint.address, at.senderAccount, FUNDED),
    );
  };
  await Promise.all([mintAndTokens(), createConfig()]);
  await createAllowance();
}, 300_000);

afterAll(async () => {
  await validator?.stop();
});

describe('the partner on a local validator', () => {
  it('captures, pays INR and confirms', async () => {
    const partner = startPartner('paid');
    const asked = await requestClaim(0n, at.route, at.partnerAccount);

    const accepted = await payCall(partner, asked);
    expect(accepted.status).toBe(201);
    const payout = await readAs(accepted, payoutSchema);
    expect(payout.status).toBe('pending');

    await tickUntil(partner, asked.claim, vault.ClaimState.PartnerConfirmed);
    expect(await balanceOf(at.partnerAccount)).toBe(AMOUNT);
    expect(await statusOf(partner, payout.id)).toBe('paid');
    // The attester only signs: the fees came from the other key.
    expect((await rpc.getBalance(attester.address).send()).value).toBe(0n);
    expect((await rpc.getBalance(partnerFees.address).send()).value).toBeLessThan(10n * SOL);
  });

  it('returns the USDC when INR fails', async () => {
    const partner = startPartner('failed');
    const asked = await requestClaim(1n, at.route, at.partnerAccount);
    const accepted = await payCall(partner, asked);
    expect(accepted.status).toBe(201);
    const { id } = await readAs(accepted, payoutSchema);

    await tickUntil(partner, asked.claim, vault.ClaimState.Refunded);
    expect(await statusOf(partner, id)).toBe('failed');

    expect(await balanceOf(at.partnerAccount)).toBe(AMOUNT);
    expect(await balanceOf(at.vaultAccount)).toBe(FUNDED - AMOUNT);
  });

  it('returns the USDC after a reversal', async () => {
    const partner = startPartner('paid');
    const asked = await requestClaim(2n, at.route, at.partnerAccount);
    const payout = await readAs(await payCall(partner, asked), payoutSchema);
    await tickUntil(partner, asked.claim, vault.ClaimState.PartnerConfirmed);

    await partner.reversePayout(payout.id, 'bank_return');
    await tickUntil(partner, asked.claim, vault.ClaimState.Refunded);
    expect(await statusOf(partner, payout.id)).toBe('reversed');

    expect(await balanceOf(at.partnerAccount)).toBe(AMOUNT);
    expect(await balanceOf(at.vaultAccount)).toBe(FUNDED - AMOUNT);
  });

  it('refuses a foreign destination', async () => {
    const partner = startPartner('paid');
    const asked = await requestClaim(3n, at.foreignRoute, at.strangerAccount);

    const refused = await payCall(partner, asked);

    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain('foreign_destination');
    expect(await partner.store.listPayouts()).toHaveLength(0);
  });
});

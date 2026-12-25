// The reader against the built program on a local validator: real transactions, real answers.
// Local only, never a real cluster.
import * as vault from '@allowance-vault/client';
import {
  addSignersToTransactionMessage,
  airdropFactory,
  appendTransactionMessageInstructions,
  assertIsSendableTransaction,
  assertIsTransactionWithBlockhashLifetime,
  compressTransactionMessageUsingAddressLookupTables,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressEncoder,
  getProgramDerivedAddress,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  getU32Encoder,
  getU64Encoder,
  address,
  AccountRole,
  lamports,
  pipe,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type Rpc,
  type SolanaRpcApi,
  type Signature,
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
import { catchUp } from '../../src/application/catch-up.js';
import { checkNode } from '../../src/application/cluster.js';
import type { ReaderDeps } from '../../src/application/ports.js';
import { sweep } from '../../src/application/sweep.js';
import { track } from '../../src/application/track.js';
import type { ChainEvent, EventName } from '../../src/domain/chain-events.js';
import { claimState } from '../../src/domain/claim-state.js';
import { PgEventStore } from '../../src/infrastructure/pg/pg-event-store.js';
import { createChainRpc } from '../../src/infrastructure/rpc/chain-rpc.js';
import { createTestDatabase, deleteEvents, type TestDatabase } from '../support/database.js';

const USDC = 1_000_000n;
const SOL = 1_000_000_000n;
const ID = 11n;
const program = vault.ALLOWANCE_VAULT_PROGRAM_ADDRESS;
const LOOKUP_PROGRAM = address('AddressLookupTab1e1111111111111111111111111');
const SYSTEM_PROGRAM = address('11111111111111111111111111111111');
const BILLER = new Uint8Array(32).fill(9);

const [authority, relayer, sender, spender, guardian, attester, mint] = await Promise.all([
  generateKeyPairSigner(),
  generateKeyPairSigner(),
  generateKeyPairSigner(),
  generateKeyPairSigner(),
  generateKeyPairSigner(),
  generateKeyPairSigner(),
  generateKeyPairSigner(),
]);

let validator: LocalValidator;
let db: TestDatabase;
let rpc: Rpc<SolanaRpcApi>;
let confirm: ReturnType<typeof sendAndConfirmTransactionFactory>;
let deps: ReaderDeps;

const sent: Signature[] = [];
const expected: EventName[] = [];

async function sign(instructions: Instruction[], tables: Record<Address, Address[]> = {}) {
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(relayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) => compressTransactionMessageUsingAddressLookupTables(m, tables),
    (m) => addSignersToTransactionMessage([relayer], m),
  );
  const signed = await signTransactionMessageWithSigners(message);
  assertIsSendableTransaction(signed);
  assertIsTransactionWithBlockhashLifetime(signed);
  return signed;
}

async function send(
  instructions: Instruction[],
  events: EventName[] = [],
  tables: Record<Address, Address[]> = {},
): Promise<Signature> {
  const signed = await sign(instructions, tables);
  await confirm(signed, { commitment: 'confirmed' });
  const signature = getSignatureFromTransaction(signed);
  sent.push(signature);
  expected.push(...events);
  return signature;
}

async function finalized(signature: Signature): Promise<void> {
  for (;;) {
    const { value } = await rpc.getSignatureStatuses([signature]).send();
    if (value[0]?.confirmationStatus === 'finalized') return;
    await sleep(500);
  }
}

const token = (owner: Address) => vault.findTokenAccountAddress(owner, mint.address);

async function addresses() {
  const allowance = await vault.findAllowanceAddress(sender.address, ID);
  return {
    allowance,
    vaultAccount: await vault.findVaultAddress(allowance),
    route: await vault.findRouteAddress(allowance, 0),
    walletRoute: await vault.findRouteAddress(allowance, 1),
    eventAuthority: await vault.findEventAuthorityAddress(),
    senderAccount: await token(sender.address),
    partnerAccount: await token(attester.address),
    familyAccount: await token(spender.address),
  };
}
let at: Awaited<ReturnType<typeof addresses>>;

const claimAt = (number: bigint) => vault.findClaimAddress(at.allowance, number);
const common = () => ({ eventAuthority: at.eventAuthority, program });
const onAllowance = () => ({ allowance: at.allowance, ...common() });

async function request(number: bigint, amount: bigint, events: EventName[], wallet = false) {
  await send(
    [
      await vault.getRequestClaimInstructionAsync({
        requester: spender,
        route: wallet ? at.walletRoute : at.route,
        destination: wallet ? at.familyAccount : at.partnerAccount,
        claim: await claimAt(number),
        mint: mint.address,
        number,
        amount,
        billerHash: BILLER,
        ...onAllowance(),
      }),
    ],
    events,
  );
}

const capture = async (number: bigint, amount: bigint) =>
  vault.getCaptureClaimInstructionAsync({
    attester: attester,
    route: at.route,
    claim: await claimAt(number),
    mint: mint.address,
    destination: at.partnerAccount,
    amount,
    ...onAllowance(),
  });

const fund = (amount: bigint) =>
  vault.getFundInstructionAsync({
    funder: sender,
    mint: mint.address,
    source: at.senderAccount,
    amount,
    ...onAllowance(),
  });

const close = async (number: bigint) =>
  vault.getCloseClaimInstructionAsync({
    route: at.route,
    claim: await claimAt(number),
    ...onAllowance(),
  });

const cancelChange = () =>
  vault.getCancelChangeInstructionAsync({
    canceller: sender,
    sender: sender.address,
    ...onAllowance(),
  });

async function setUp(): Promise<void> {
  const rent = await rpc.getMinimumBalanceForRentExemption(82n).send();
  await send(createMint(relayer, mint, rent));
  await send([
    await createTokenAccount(relayer, sender.address, mint.address),
    await createTokenAccount(relayer, attester.address, mint.address),
    await createTokenAccount(relayer, spender.address, mint.address),
    mintTo(relayer, mint.address, at.senderAccount, 1_000n * USDC),
  ]);
  await send([
    await vault.getCreateConfigInstructionAsync({
      authority: authority,
      config: await vault.findConfigAddress(),
      programData: await vault.findProgramDataAddress(),
      pauseAuthority: authority.address,
      ...common(),
    }),
  ]);
}

async function createAllowance(): Promise<void> {
  const route = (to: Address, destination: Address, kind: vault.RouteKind, by: Address | null) =>
    vault.getAddInitialRouteInstructionAsync({
      sender: sender,
      destination,
      route: to,
      args: { kind, attester: by },
      ...onAllowance(),
    });
  await send(
    [
      await vault.getCreateAllowanceInstructionAsync({
        sender: sender,
        mint: mint.address,
        id: ID,
        spender: spender.address,
        guardian: guardian.address,
        withdrawalWallet: sender.address,
        cap: 500n * USDC,
        threshold: 200n * USDC,
        periodAnchor: BigInt(Math.floor(Date.now() / 1000) - 3600),
        periodLength: BigInt(30 * 24 * 60 * 60),
        rentLamports: SOL / 10n,
        ...onAllowance(),
      }),
      await route(at.route, at.partnerAccount, vault.RouteKind.AdBankWire, attester.address),
      await route(at.walletRoute, at.familyAccount, vault.RouteKind.Wallet, null),
    ],
    ['AllowanceCreated', 'RouteAdded', 'RouteAdded'],
  );
}

async function claims(): Promise<void> {
  const guardianOn = async (number: bigint) => ({
    guardian: guardian,
    claim: await claimAt(number),
    ...onAllowance(),
  });
  const attesterOn = async (number: bigint) => ({
    attester: attester,
    route: at.route,
    claim: await claimAt(number),
    ...onAllowance(),
  });
  await send([await fund(600n * USDC)], ['Funded']);

  await request(0n, 120n * USDC, ['ClaimRequested', 'ClaimApproved']);
  const confirmed = vault.getConfirmPayoutInstruction({
    ...(await attesterOn(0n)),
    receiptHash: new Uint8Array(32).fill(4),
  });
  await send([await capture(0n, 120n * USDC)], ['ClaimReleased']);
  await send([confirmed], ['PayoutConfirmed']);

  await request(1n, 250n * USDC, ['ClaimRequested']);
  await send(
    [
      await vault.getApproveClaimInstructionAsync({
        ...(await guardianOn(1n)),
        route: at.route,
        mint: mint.address,
        destination: at.partnerAccount,
        amount: 250n * USDC,
        routeArg: at.route,
        billerHash: BILLER,
      }),
    ],
    ['ClaimApproved'],
  );
  await send([await capture(1n, 250n * USDC)], ['ClaimReleased']);
  await send(
    [vault.getFailPayoutInstruction({ ...(await attesterOn(1n)), reason: 3 })],
    ['PayoutFailed'],
  );
  await send(
    [
      await vault.getRefundClaimInstructionAsync({
        ...(await attesterOn(1n)),
        mint: mint.address,
        source: at.partnerAccount,
      }),
    ],
    ['ClaimRefunded'],
  );
  await send([await close(1n)], ['ClaimClosed']);

  await request(2n, 50n * USDC, ['ClaimRequested', 'ClaimReleased'], true);
  await request(3n, 10n * USDC, ['ClaimRequested', 'ClaimApproved']);
  await send(
    [
      vault.getCancelClaimInstruction({
        canceller: spender,
        claim: await claimAt(3n),
        ...onAllowance(),
      }),
    ],
    ['ClaimCancelled'],
  );
  await send([await close(3n)], ['ClaimClosed']);
  await request(4n, 250n * USDC, ['ClaimRequested']);
  await send([vault.getRejectClaimInstruction(await guardianOn(4n))], ['ClaimRejected']);
}

async function ruleChanges(): Promise<void> {
  const asGuardian = { guardian: guardian, ...onAllowance() };
  const asSender = { sender: sender, ...onAllowance() };
  await send([vault.getResignInstruction(asGuardian)], ['GuardianResigning']);
  await send([vault.getCancelResignationInstruction(asGuardian)], ['ResignationCancelled']);
  const change = { cap: 600n * USDC, threshold: null, resume: false, spender: null };
  await send(
    [await vault.getQueueLimitsInstructionAsync({ ...asSender, change })],
    ['LimitsQueued'],
  );
  await send([await cancelChange()], ['ChangeCancelled']);
  await send(
    [
      await vault.getQueueRouteInstructionAsync({
        ...asSender,
        destination: at.familyAccount,
        args: { kind: vault.RouteKind.Wallet, attester: null },
      }),
    ],
    ['RouteQueued'],
  );
  await send([await cancelChange()], ['ChangeCancelled']);
  await send(
    [await vault.getQueueGuardianInstructionAsync({ ...asSender, guardian: null })],
    ['GuardianQueued'],
  );
  await send([await cancelChange()], ['ChangeCancelled']);
  await send(
    [
      await vault.getQueueWithdrawalWalletInstructionAsync({
        ...asSender,
        wallet: spender.address,
      }),
    ],
    ['WithdrawalWalletQueued'],
  );
  await send([await cancelChange()], ['ChangeCancelled']);
  await send(
    [
      await vault.getTightenInstructionAsync({
        ...asSender,
        cap: 450n * USDC,
        threshold: null,
        pause: false,
        revokeSpender: false,
      }),
    ],
    ['RulesTightened'],
  );
  await send(
    [
      await vault.getUndoTighteningInstructionAsync({
        ...asGuardian,
        sender: sender.address,
      }),
    ],
    ['TighteningUndone'],
  );
  await send(
    [await vault.getDisableRouteInstructionAsync({ ...asSender, route: at.walletRoute })],
    ['RouteDisabled'],
  );
  await send(
    [
      await vault.getWithdrawInstructionAsync({
        ...asSender,
        mint: mint.address,
        withdrawalWallet: sender.address,
        destination: at.senderAccount,
        amount: 100n * USDC,
      }),
    ],
    ['Withdrawn'],
  );
  await send(
    [await vault.getWithdrawRentInstructionAsync({ ...asSender, amount: SOL / 100n })],
    ['RentWithdrawn'],
  );
}

const joined = (...parts: ReadonlyArray<ArrayLike<number>>) =>
  new Uint8Array(parts.flatMap((part) => Array.from(part)));

/** A funding whose allowance, vault and mint are named through a lookup table. */
async function fundThroughLookupTable(): Promise<Signature> {
  const slot = await rpc.getSlot({ commitment: 'finalized' }).send();
  const [table, bump] = await getProgramDerivedAddress({
    programAddress: LOOKUP_PROGRAM,
    seeds: [getAddressEncoder().encode(relayer.address), getU64Encoder().encode(slot)],
  });
  const accounts = [
    { address: table, role: AccountRole.WRITABLE },
    { address: relayer.address, role: AccountRole.READONLY_SIGNER, signer: relayer },
    { address: relayer.address, role: AccountRole.WRITABLE_SIGNER, signer: relayer },
    { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
  ];
  const listed = [at.allowance, at.vaultAccount, mint.address];
  await send([
    {
      programAddress: LOOKUP_PROGRAM,
      accounts,
      data: joined(getU32Encoder().encode(0), getU64Encoder().encode(slot), [bump]),
    },
    {
      programAddress: LOOKUP_PROGRAM,
      accounts,
      data: joined(
        getU32Encoder().encode(2),
        getU64Encoder().encode(BigInt(listed.length)),
        ...listed.map((entry) => getAddressEncoder().encode(entry)),
      ),
    },
  ]);
  // A table can be used from the slot after the one that filled it.
  const filled = await rpc.getSlot({ commitment: 'confirmed' }).send();
  while ((await rpc.getSlot({ commitment: 'confirmed' }).send()) <= filled + 1n) await sleep(400);
  return send([await fund(5n * USDC)], ['Funded'], { [table]: listed });
}

beforeAll(async () => {
  [validator, db] = await Promise.all([
    startValidator(program, authority.address),
    createTestDatabase(),
  ]);
  rpc = createSolanaRpc(validator.url);
  const url = validator.url.replace('http', 'ws').replace(/\d+$/, (port) => `${Number(port) + 1}`);
  const rpcSubscriptions = createSolanaRpcSubscriptions(url);
  confirm = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions });
  const airdrop = airdropFactory({ rpc, rpcSubscriptions });
  await Promise.all(
    [authority, relayer, sender].map((signer) =>
      airdrop({
        commitment: 'confirmed',
        lamports: lamports(10n * SOL),
        recipientAddress: signer.address,
      }),
    ),
  );
  at = await addresses();
  deps = {
    rpc: createChainRpc(rpc),
    store: new PgEventStore(db.pool),
    config: {
      genesisHash: await rpc.getGenesisHash().send(),
      mints: new Set([mint.address]),
      pageSize: 7,
    },
  };
});

afterAll(async () => {
  await validator?.stop();
  await db?.drop();
});

const names = (events: ChainEvent[]) => events.map((event) => event.body.name);

/** A claim's state and amounts, by its events and by its account. */
async function readClaim(events: ChainEvent[], number: bigint) {
  const own = events.filter((e) => 'claim' in e.body.data && e.body.data.number === number);
  const account = await vault.fetchMaybeClaim(rpc, await claimAt(number));
  const amounts = own.flatMap(({ body }) => ('amount' in body.data ? [body.data.amount] : []));
  const fromEvents = { state: claimState(names(own)), amounts: new Set(amounts) };
  const onChain = account.exists
    ? { state: account.data.state, amounts: new Set([account.data.amount]) }
    : undefined;
  return { fromEvents, onChain, ignored: fromEvents };
}

describe('the reader on a local validator', () => {
  let lookup: Signature;

  it('runs the whole flow with the client', async () => {
    await setUp();
    await createAllowance();
    await claims();
    await ruleChanges();
    lookup = await fundThroughLookupTable();
    // Left open, approved and waiting for the partner.
    await request(5n, 30n * USDC, ['ClaimRequested', 'ClaimApproved']);
    const newest = sent.at(-1);
    if (newest === undefined) throw new Error('nothing was sent');
    await finalized(newest);

    expect(sent.length).toBeGreaterThan(30);
  });

  it('reads every event, in order, and agrees with the accounts', async () => {
    await track(deps, at.allowance);
    expect(await catchUp(deps, at.allowance)).toBe('done');
    const events = await deps.store.events(at.allowance);

    expect(names(events)).toEqual(expected);
    expect(events.filter((e) => e.key.signature === lookup).map((e) => e.body.name)).toEqual([
      'Funded',
    ]);
    expect(await sweep(deps, at.allowance)).toEqual({ outcome: 'trusted' });

    const { data } = await vault.fetchAllowance(rpc, at.allowance);
    expect(data.nextClaim).toBe(6n);
    const last = events.findLast((e) => 'trackedFunds' in e.body.data);
    expect(last?.body.data).toMatchObject({ trackedFunds: data.trackedFunds });
    const numbers = Array.from({ length: Number(data.nextClaim) }, (_, i) => BigInt(i));
    const claimsNow = await Promise.all(numbers.map((n) => readClaim(events, n)));
    // Claims 1 and 3 were closed; every other one must be what its events say.
    expect(claimsNow.map((c) => c.onChain === undefined)).toEqual([
      false,
      true,
      false,
      true,
      false,
      false,
    ]);
    expect(claimsNow.map((c) => c.fromEvents)).toEqual(
      claimsNow.map((c) => c.onChain ?? c.ignored),
    );
  });

  it('gets a lost event back from the node', async () => {
    const before = await deps.store.events(at.allowance);
    await deleteEvents(db.pool, at.allowance, 'ClaimApproved');

    expect(await sweep(deps, at.allowance)).toEqual({ outcome: 'trusted' });
    const after = await deps.store.events(at.allowance);
    expect(names(after).toSorted()).toEqual(names(before).toSorted());
  });

  it('asks the node the questions of the startup check', async () => {
    const young = { ...deps, config: { ...deps.config, oldTransaction: sent[0] } };
    await expect(checkNode(young)).rejects.toThrow(
      expect.objectContaining({ reason: 'transaction_too_recent' }),
    );
    const elsewhere = { ...deps, config: { ...deps.config, genesisHash: program } };
    await expect(checkNode(elsewhere)).rejects.toThrow(
      expect.objectContaining({ reason: 'wrong_genesis' }),
    );
  });

  // Anyone can send one, so it must not stop the reader.
  it('passes a stranger’s transaction that failed before it ran', async () => {
    const { address: nowhere } = await generateKeyPairSigner();
    const signed = await sign([
      {
        programAddress: nowhere,
        accounts: [{ address: at.allowance, role: AccountRole.READONLY }],
      },
    ]);
    const wire = getBase64EncodedWireTransaction(signed);
    await rpc.sendTransaction(wire, { encoding: 'base64', skipPreflight: true }).send();
    const signature = getSignatureFromTransaction(signed);
    await finalized(signature);

    expect(await sweep(deps, at.allowance)).toEqual({ outcome: 'trusted' });

    const listed = await deps.rpc.getSignatures(at.allowance, { limit: 1000 });
    expect(listed[0]?.signature).toBe(signature);
    expect(await deps.rpc.getTransaction(signature)).toMatchObject({ failed: true, inner: [] });
    const raw = await rpc
      .getTransaction(signature, { encoding: 'json', maxSupportedTransactionVersion: 0 })
      .send();
    expect(raw?.meta?.innerInstructions ?? null).toBeNull();
  });

  it('reads a failure report sent on its own', async () => {
    await send([await capture(5n, 30n * USDC)]);
    const alone = await send([
      vault.getFailPayoutInstruction({
        attester,
        route: at.route,
        claim: await claimAt(5n),
        reason: 4,
        ...onAllowance(),
      }),
    ]);
    await finalized(alone);

    expect(await sweep(deps, at.allowance)).toEqual({ outcome: 'trusted' });
    const stored = await deps.store.events(at.allowance);
    const read = stored.filter((event) => event.key.signature === alone);
    expect(names(read)).toEqual(['PayoutFailed']);
  });
});

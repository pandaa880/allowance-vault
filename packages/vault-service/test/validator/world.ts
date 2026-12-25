// Everything the run needs on a local validator: keys, a mint, allowances and claims, and the
// processes. Throwaway keys, made for this run only. Never a real cluster.
import * as vault from '@allowance-vault/client';
import { InMemoryRecordStore } from '@allowance-vault/client/testing';
import {
  addSignersToTransactionMessage,
  airdropFactory,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  lamports,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Signature,
} from '@solana/kit';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startValidator } from '../../../client/test/validator/local-validator.js';
import {
  createMint,
  createTokenAccount,
  mintTo,
} from '../../../client/test/validator/token-instructions.js';
import { newKeyBytes } from '../support/keys.js';

export const USDC = 1_000_000n;
const SOL = 1_000_000_000n;
export const FUNDED = 600n * USDC;
export const DETAILS = 'upi:amma@okbank';
const program = vault.ALLOWANCE_VAULT_PROGRAM_ADDRESS;
/** Short slots: the service wants to see a transaction 1000 slots old before it reads. */
const FAST_SLOTS = ['--ticks-per-slot', '4'];
const OLD_ENOUGH = 1_010n;

export async function until(
  what: string,
  ready: () => Promise<boolean>,
  limitMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}

export function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

const loader = fileURLToPath(
  new URL('../../../payout-workflow/test/support/ts-resolve.mjs', import.meta.url),
);

export interface Child {
  readonly process: ChildProcess;
  /** What it wrote to stderr. */
  output(): string;
  /** Asks it to stop, and gives its exit code. */
  stop(): Promise<number | null>;
  kill(): Promise<void>;
}

export function startScript(
  script: string,
  args: ReadonlyArray<string>,
  env: Record<string, string>,
  stdout: 'ignore' | 'pipe' = 'ignore',
): Child {
  const path = fileURLToPath(new URL(script, import.meta.url));
  const flags = ['--experimental-transform-types', '--disable-warning=ExperimentalWarning'];
  const child = spawn(process.execPath, [...flags, '--import', loader, path, ...args], {
    env: { PATH: process.env['PATH'] ?? '', ...env },
    stdio: ['ignore', stdout, 'pipe'],
  });
  let written = '';
  child.stderr?.on('data', (chunk: Buffer) => (written += chunk.toString()));
  const exited = once(child, 'exit');
  const end = async (signal: NodeJS.Signals) => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    const forced = setTimeout(() => child.kill('SIGKILL'), 30_000);
    await exited;
    clearTimeout(forced);
  };
  return {
    process: child,
    output: () => written,
    async stop() {
      await end('SIGINT');
      return child.exitCode;
    },
    kill: () => end('SIGKILL'),
  };
}

async function newSigner(path: string): Promise<KeyPairSigner> {
  const bytes = newKeyBytes();
  await writeFile(path, JSON.stringify(bytes));
  return createKeyPairSignerFromBytes(Uint8Array.from(bytes));
}

export async function startWorld() {
  const directory = await mkdtemp(join(tmpdir(), 'vault-service-'));
  const keyPath = (name: string) => join(directory, `${name}.json`);
  const key = (name: string) => newSigner(keyPath(name));
  const [authority, relayer, sender, spender, mint] = await Promise.all([
    key('authority'),
    key('relayer'),
    key('sender'),
    key('spender'),
    key('mint'),
  ]);
  const [attester, foreignAttester, partnerFees, expiryFees] = await Promise.all([
    key('attester'),
    key('foreign'),
    key('partner-fees'),
    key('expiry-fees'),
  ]);

  const validator = await startValidator(program, authority.address, FAST_SLOTS);
  const rpc = createSolanaRpc(validator.url);
  const cluster = vault.createClusterRpc(rpc);
  const records = new InMemoryRecordStore();
  const eventAuthority = await vault.findEventAuthorityAddress();
  const common = { eventAuthority, program };
  const token = (owner: Address) => vault.findTokenAccountAddress(owner, mint.address);
  const senderAccount = await token(sender.address);
  const settlement = await token(attester.address);

  async function send(...instructions: Instruction[]): Promise<void> {
    const prepared = await vault.prepare({
      rpc: cluster,
      feePayer: relayer.address,
      instructions,
      maxPriorityFeeLamports: 10_000n,
    });
    if (!prepared.ok) throw new Error(`refused: ${prepared.failure.kind}`);
    const transaction = await signTransactionMessageWithSigners(
      addSignersToTransactionMessage([relayer], prepared.message),
    );
    const signed = { transaction, blockhashSlot: prepared.blockhashSlot };
    const outcome = await vault.land(signed, records, cluster, vault.systemClock);
    if (outcome.outcome !== 'landed') throw new Error(`not landed: ${outcome.outcome}`);
  }

  async function setUpCluster(): Promise<Signature> {
    const url = validator.url.replace('http', 'ws').replace(/\d+$/, (p) => `${Number(p) + 1}`);
    const airdrop = airdropFactory({ rpc, rpcSubscriptions: createSolanaRpcSubscriptions(url) });
    const [first] = await Promise.all(
      [authority, relayer, sender, partnerFees, expiryFees].map((signer) =>
        airdrop({
          commitment: 'finalized',
          lamports: lamports(10n * SOL),
          recipientAddress: signer.address,
        }),
      ),
    );
    const rent = await rpc.getMinimumBalanceForRentExemption(82n).send();
    await send(...createMint(relayer, mint, rent));
    await send(
      await createTokenAccount(relayer, sender.address, mint.address),
      await createTokenAccount(relayer, attester.address, mint.address),
      await createTokenAccount(relayer, foreignAttester.address, mint.address),
      mintTo(relayer, mint.address, senderAccount, 2n * FUNDED),
    );
    await send(
      await vault.getCreateConfigInstructionAsync({
        authority: authority,
        config: await vault.findConfigAddress(),
        programData: await vault.findProgramDataAddress(),
        pauseAuthority: authority.address,
        ...common,
      }),
    );
    if (first === undefined) throw new Error('no airdrop');
    return first;
  }

  /** A funded allowance with a partner route for our attester and one for a foreign one. */
  async function createAllowance(id: bigint) {
    const allowance = await vault.findAllowanceAddress(sender.address, id);
    const route = await vault.findRouteAddress(allowance, 0);
    const foreignRoute = await vault.findRouteAddress(allowance, 1);
    const foreignSettlement = await token(foreignAttester.address);
    const partnerRoute = (at: Address, destination: Address, attesterKey: Address) =>
      vault.getAddInitialRouteInstructionAsync({
        sender: sender,
        allowance,
        destination,
        route: at,
        args: { kind: vault.RouteKind.AdBankWire, attester: attesterKey },
        ...common,
      });
    await send(
      await vault.getCreateAllowanceInstructionAsync({
        sender: sender,
        mint: mint.address,
        allowance,
        id,
        spender: spender.address,
        guardian: null,
        withdrawalWallet: sender.address,
        cap: 500n * USDC,
        threshold: 200n * USDC,
        periodAnchor: BigInt(Math.floor(Date.now() / 1000) - 3600),
        periodLength: BigInt(30 * 24 * 60 * 60),
        rentLamports: SOL / 10n,
        ...common,
      }),
      await partnerRoute(route, settlement, attester.address),
      await partnerRoute(foreignRoute, foreignSettlement, foreignAttester.address),
    );
    await send(
      await vault.getFundInstructionAsync({
        funder: sender,
        allowance,
        mint: mint.address,
        source: senderAccount,
        amount: FUNDED,
        ...common,
      }),
    );
    return {
      address: allowance,
      vaultAccount: await vault.findVaultAddress(allowance),
      route: { address: route, destination: settlement },
      foreignRoute: { address: foreignRoute, destination: foreignSettlement },
    };
  }

  type Allowance = Awaited<ReturnType<typeof createAllowance>>;

  /** The payee is stored before the request is sent, as the family's app will do it. */
  async function requestClaim(
    allowance: Allowance,
    number: bigint,
    amount: bigint,
    store: (claim: Address, salt: Uint8Array) => Promise<unknown>,
    route = allowance.route,
  ): Promise<Address> {
    const claim = await vault.findClaimAddress(allowance.address, number);
    const salt = crypto.getRandomValues(new Uint8Array(32));
    await store(claim, salt);
    await send(
      await vault.getRequestClaimInstructionAsync({
        requester: spender,
        allowance: allowance.address,
        route: route.address,
        claim,
        mint: mint.address,
        destination: route.destination,
        number,
        amount,
        billerHash: await vault.billerHash(salt, DETAILS),
        ...common,
      }),
    );
    return claim;
  }

  const cancelClaim = (allowance: Allowance, claim: Address) =>
    send(
      vault.getCancelClaimInstruction({
        canceller: spender,
        allowance: allowance.address,
        claim,
        ...common,
      }),
    );

  return {
    rpc,
    cluster,
    url: validator.url,
    mint: mint.address,
    settlement,
    attester,
    partnerFees,
    expiryFees,
    keyPath,
    createAllowance,
    requestClaim,
    cancelClaim,
    setUpCluster,
    claimState: async (claim: Address) =>
      (await vault.fetchClaim(rpc, claim, { commitment: 'confirmed' })).data.state,
    balanceOf: async (account: Address) =>
      BigInt((await rpc.getTokenAccountBalance(account).send()).value.amount),
    async waitForAge(signature: Signature) {
      const found = await rpc
        .getSignatureStatuses([signature], { searchTransactionHistory: true })
        .send();
      const slot = found.value[0]?.slot;
      if (slot === undefined) throw new Error('the old transaction is unknown');
      await until(
        'an old enough transaction',
        async () => (await rpc.getSlot({ commitment: 'finalized' }).send()) - slot >= OLD_ENOUGH,
        120_000,
      );
    },
    async stop() {
      await validator.stop();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

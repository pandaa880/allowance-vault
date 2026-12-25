/**
 * `pnpm devnet`: the whole product against a real cluster, with test tokens and a mock partner. One
 * claim is paid through the partner after the guardian approves it, one goes straight to a family
 * wallet, and the three-way report must then be clean. Needs `RPC_URL`, `KEYS_DIR` (devnet-only
 * keys), Postgres and Temporal. It takes about 20 minutes: the report wants a window that ended 10
 * minutes ago. `docs/devnet-run.md` is written only if every check holds, and names no address but
 * the program's; those go to `last-run.json` beside the keys.
 */
import { deepStrictEqual, equal, ok } from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import * as vault from '@allowance-vault/client';
import { InMemoryRecordStore } from '@allowance-vault/client/testing';
import { createPgLedger } from '@allowance-vault/ledger';
import { generateWebhookSecret } from '@allowance-vault/mock-partner';
import { ledgerClaimId } from '@allowance-vault/payout-workflow';
import { DEFAULT_CHAIN_SAFETY_MARGIN_MS } from '@allowance-vault/reconciliation';
import {
  addSignersToTransactionMessage,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
} from '@solana/kit';
import {
  createMint,
  createTokenAccount,
  mintTo,
  transferSol,
} from '../../../client/test/validator/token-instructions.js';
import { z } from 'zod';
import { createTestDatabase } from '../../../events/test/support/database.js';
import { startTemporal } from '../../../payout-workflow/test/support/harness.js';
import { PgDetailsStore } from '../../src/infrastructure/pg/pg-details-store.js';
import { freePort, startScript, until, USDC, type Child } from '../validator/world.js';

const DEVNET = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
/** Mainnet and testnet: refused also behind a tunnel that makes them look local. */
const FORBIDDEN = new Set([
  '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY',
]);
const MINUTE = 60_000;
const SOL = 1_000_000_000n;
/** The reader wants a transaction this many slots old before it trusts the node's history. */
const OLD_ENOUGH = 1_010n;
const DETAILS = 'upi:demo@example';
const RATE = '8469';
const FUNDED = 600n * USDC;
const CAP = 500n * USDC;
const THRESHOLD = 200n * USDC;
const PARTNER_CLAIM = 240n * USDC;
const WALLET_CLAIM = 35n * USDC;
const NOTICE = 'devnet · test tokens · the INR payout is simulated';

const page: string[] = [];
const say = (text: string): void => {
  page.push(text);
  process.stdout.write(`${text}\n`);
};

function setting(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
}

/** An error may quote the RPC URL, which can carry an API key. Only the text around it is shown. */
process.on('uncaughtException', (error) => {
  const secrets = [process.env['RPC_URL'], URL.parse(process.env['RPC_URL'] ?? '')?.search];
  const shown = secrets.reduce<string>(
    (text, secret) => (secret ? text.replaceAll(secret, '<hidden>') : text),
    error.stack ?? error.message,
  );
  process.stderr.write(`${shown}\n`);
  process.exit(1);
});

const rpcUrl = setting('RPC_URL');
const keysDir = setting('KEYS_DIR');
const keyPath = (name: string) => join(keysDir, `${name}.json`);
async function key(name: string) {
  try {
    const bytes: unknown = JSON.parse(await readFile(keyPath(name), 'utf8'));
    const secret = z.array(z.number()).length(64).parse(bytes);
    return await createKeyPairSignerFromBytes(Uint8Array.from(secret));
  } catch {
    // The reason is dropped: it may quote the file.
    throw new Error(`the key ${name} is missing or not usable`);
  }
}

const rpc = createSolanaRpc(rpcUrl);
const cluster = vault.createClusterRpc(rpc);
const genesisHash = await rpc.getGenesisHash().send();
const local = ['127.0.0.1', 'localhost'].includes(new URL(rpcUrl).hostname);
ok(
  genesisHash === DEVNET || (local && !FORBIDDEN.has(genesisHash)),
  'only devnet or a validator on this machine',
);

const [deployer, sender, spender, guardian, partner, relayer, pauseAuthority, mint] =
  await Promise.all([
    key('deployer'),
    key('sender'),
    key('spender'),
    key('guardian'),
    key('partner'),
    key('relayer'),
    key('pause-authority'),
    key('mint'),
  ]);
const program = vault.ALLOWANCE_VAULT_PROGRAM_ADDRESS;
const common = { eventAuthority: await vault.findEventAuthorityAddress(), program };
const token = (owner: Address) => vault.findTokenAccountAddress(owner, mint.address);
const records = new InMemoryRecordStore();

async function send(feePayer: typeof relayer, ...instructions: Instruction[]): Promise<void> {
  const prepared = await vault.prepare({
    rpc: cluster,
    feePayer: feePayer.address,
    instructions,
    maxPriorityFeeLamports: 100_000n,
  });
  if (!prepared.ok) throw new Error(`refused: ${JSON.stringify(prepared.failure)}`);
  const transaction = await signTransactionMessageWithSigners(
    addSignersToTransactionMessage([feePayer], prepared.message),
  );
  const signed = { transaction, blockhashSlot: prepared.blockhashSlot };
  const outcome = await vault.land(signed, records, cluster, vault.systemClock);
  equal(outcome.outcome, 'landed');
}

const exists = async (account: Address) =>
  (await rpc.getAccountInfo(account, { encoding: 'base64' }).send()).value !== null;
const tokens = async (account: Address) =>
  BigInt(
    (await rpc.getTokenAccountBalance(account, { commitment: 'confirmed' }).send()).value.amount,
  );

/** Gives a key SOL from the deployer when it runs low. */
async function topUp(to: Address, least: bigint): Promise<void> {
  const { value } = await rpc.getBalance(to).send();
  if (value < least) await send(deployer, transferSol(deployer, to, least - value));
}

/** Once per cluster: the config and the test USDC. A second run finds them. */
async function setUpCluster(): Promise<void> {
  await topUp(relayer.address, SOL / 5n);
  await topUp(sender.address, SOL / 10n);
  const config = await vault.findConfigAddress();
  if (!(await exists(config))) {
    await send(
      deployer,
      await vault.getCreateConfigInstructionAsync({
        authority: deployer,
        config,
        programData: await vault.findProgramDataAddress(),
        pauseAuthority: pauseAuthority.address,
        ...common,
      }),
    );
  }
  if (!(await exists(mint.address))) {
    const rent = await rpc.getMinimumBalanceForRentExemption(82n).send();
    await send(relayer, ...createMint(relayer, mint, rent));
  }
  for (const owner of [sender.address, spender.address, partner.address]) {
    if (!(await exists(await token(owner)))) {
      await send(relayer, await createTokenAccount(relayer, owner, mint.address));
    }
  }
  await send(relayer, mintTo(relayer, mint.address, await token(sender.address), FUNDED));
}

async function createAllowance() {
  const id = BigInt(Date.now());
  const address = await vault.findAllowanceAddress(sender.address, id);
  const partnerRoute = await vault.findRouteAddress(address, 0);
  const walletRoute = await vault.findRouteAddress(address, 1);
  const [settlement, family] = [await token(partner.address), await token(spender.address)];
  const route = (
    at: Address,
    destination: Address,
    args: { kind: vault.RouteKind; attester: Address | null },
  ) =>
    vault.getAddInitialRouteInstructionAsync({
      sender,
      allowance: address,
      destination,
      route: at,
      args,
      ...common,
    });
  await send(
    relayer,
    await vault.getCreateAllowanceInstructionAsync({
      sender,
      mint: mint.address,
      allowance: address,
      id,
      spender: spender.address,
      guardian: guardian.address,
      withdrawalWallet: sender.address,
      cap: CAP,
      threshold: THRESHOLD,
      periodAnchor: BigInt(Math.floor(Date.now() / 1000) - 3600),
      periodLength: BigInt(30 * 24 * 60 * 60),
      rentLamports: SOL / 50n,
      ...common,
    }),
    await route(partnerRoute, settlement, {
      kind: vault.RouteKind.AdBankWire,
      attester: partner.address,
    }),
    await route(walletRoute, family, { kind: vault.RouteKind.Wallet, attester: null }),
  );
  await send(
    relayer,
    await vault.getFundInstructionAsync({
      funder: sender,
      allowance: address,
      mint: mint.address,
      source: await token(sender.address),
      amount: FUNDED,
      ...common,
    }),
  );
  return {
    address,
    vaultAccount: await vault.findVaultAddress(address),
    partner: { route: partnerRoute, destination: settlement },
    wallet: { route: walletRoute, destination: family },
  };
}
type Allowance = Awaited<ReturnType<typeof createAllowance>>;

async function request(
  allowance: Allowance,
  number: bigint,
  amount: bigint,
  { route, destination }: Allowance['partner'],
  store: (claim: Address, salt: Uint8Array) => Promise<unknown> = async () => undefined,
) {
  const claim = await vault.findClaimAddress(allowance.address, number);
  const salt = crypto.getRandomValues(new Uint8Array(32));
  await store(claim, salt);
  const billerHash = await vault.billerHash(salt, DETAILS);
  await send(
    relayer,
    await vault.getRequestClaimInstructionAsync({
      requester: spender,
      allowance: allowance.address,
      route,
      claim,
      mint: mint.address,
      destination,
      number,
      amount,
      billerHash,
      ...common,
    }),
  );
  return { claim, billerHash };
}

const claimState = async (claim: Address) =>
  (await vault.fetchClaim(rpc, claim, { commitment: 'confirmed' })).data.state;

/** An old transaction of our own, waited for until it is old enough. */
async function oldTransaction() {
  const history = await rpc
    .getSignaturesForAddress(await vault.findConfigAddress(), { limit: 1000 })
    .send();
  const oldest = history.at(-1);
  if (oldest === undefined) throw new Error('the config has no history');
  await until(
    'an old enough transaction',
    async () => (await rpc.getSlot({ commitment: 'finalized' }).send()) - oldest.slot >= OLD_ENOUGH,
    15 * MINUTE,
  );
  return oldest.signature;
}

async function finished(child: Child): Promise<void> {
  await until('the command to end', async () => child.process.exitCode !== null, 2 * MINUTE);
  equal(child.output(), '');
  equal(child.process.exitCode, 0);
}

const cleanups: Array<() => Promise<unknown>> = [];
const usdc = (amount: bigint) => `${amount / USDC} USDC`;

async function main(): Promise<void> {
  say('# The recorded run on chain');
  say(`\n${NOTICE}\n`);
  await setUpCluster();
  const allowance = await createAllowance();
  say(
    `1. An allowance was created on chain and funded with ${usdc(FUNDED)}. The cap is ${usdc(CAP)}`,
  );
  say(`   a month, and claims above ${usdc(THRESHOLD)} need the guardian.`);

  const database = await createTestDatabase({ migrated: false });
  cleanups.push(() => database.drop());
  const temporal = await startTemporal();
  cleanups.push(() => temporal.teardown());
  const [partnerPort, webhookPort] = [await freePort(), await freePort()];
  const env: Record<string, string> = {
    DATABASE_URL: database.pool.options.connectionString ?? '',
    RPC_URL: rpcUrl,
    GENESIS_HASH: genesisHash,
    USDC_MINT: mint.address,
    OLD_TRANSACTION: await oldTransaction(),
    TEMPORAL_ADDRESS: temporal.address,
    TEMPORAL_NAMESPACE: 'default',
    PARTNER_URL: `http://127.0.0.1:${partnerPort}`,
    PARTNER_ATTESTER: partner.address,
    PARTNER_SETTLEMENT: allowance.partner.destination,
    FEE_PAYER_KEY_FILE: keyPath('relayer'),
    MOCK_PARTNER_WEBHOOK_SECRET: generateWebhookSecret(),
    WEBHOOK_PORT: String(webhookPort),
    ATTESTER_KEY_FILE: keyPath('partner'),
    PARTNER_FEE_PAYER_KEY_FILE: keyPath('relayer'),
    PARTNER_PORT: String(partnerPort),
    WEBHOOK_URL: `http://127.0.0.1:${webhookPort}/webhooks/partner`,
  };
  await finished(startScript('../../src/main.ts', ['migrate'], env));
  await finished(startScript('../../src/main.ts', ['track', allowance.address], env));
  const running = ['../../src/partner.ts', '../../src/main.ts'].map((entry) =>
    startScript(entry, [], env),
  );
  cleanups.push(() => Promise.all(running.map((child) => child.stop())));
  const alive = () => {
    for (const child of running) equal(child.process.exitCode, null, child.output());
  };

  const from = Date.now();
  const details = new PgDetailsStore(database.pool);
  const partnerBefore = await tokens(allowance.partner.destination);
  const paid = await request(
    allowance,
    0n,
    PARTNER_CLAIM,
    allowance.partner,
    (claimAddress, salt) =>
      details.put({ claimAddress, details: DETAILS, salt, confirmedRate: RATE }),
  );
  equal(await claimState(paid.claim), vault.ClaimState.Requested);
  say(
    `2. The family asked for ${usdc(PARTNER_CLAIM)} to a bank account. It waited for the guardian.`,
  );
  await send(
    relayer,
    await vault.getApproveClaimInstructionAsync({
      guardian,
      allowance: allowance.address,
      claim: paid.claim,
      mint: mint.address,
      route: allowance.partner.route,
      destination: allowance.partner.destination,
      amount: PARTNER_CLAIM,
      routeArg: allowance.partner.route,
      billerHash: paid.billerHash,
      ...common,
    }),
  );
  say('3. The guardian approved exactly that amount, route and payee.');
  const ledger = createPgLedger(database.pool);
  await until(
    'the payout',
    async () => {
      alive();
      const status = await ledger.claimStatus(ledgerClaimId(paid.claim));
      return (
        status.ok &&
        status.value.status.state === 'paid' &&
        (await claimState(paid.claim)) === vault.ClaimState.PartnerConfirmed
      );
    },
    10 * MINUTE,
  );
  equal((await tokens(allowance.partner.destination)) - partnerBefore, PARTNER_CLAIM);
  say(
    '4. The partner collected the USDC on chain, waited until that was final, paid the simulated',
  );
  say('   INR and confirmed it on chain. The payout started by itself.');

  const familyBefore = await tokens(allowance.wallet.destination);
  await request(allowance, 1n, WALLET_CLAIM, allowance.wallet);
  equal((await tokens(allowance.wallet.destination)) - familyBefore, WALLET_CLAIM);
  equal(await tokens(allowance.vaultAccount), FUNDED - PARTNER_CLAIM - WALLET_CLAIM);
  say(`5. ${usdc(WALLET_CLAIM)} went straight to the family's wallet in one transaction.`);
  equal((await rpc.getBalance(spender.address).send()).value, 0n);
  say('6. The family member needed no SOL: their key still holds none.');

  const to = Date.now();
  await sleep(DEFAULT_CHAIN_SAFETY_MARGIN_MS + 5_000);
  alive();
  const report = await reconciled(from, to, env);
  deepStrictEqual(
    report.findings.map((finding) => finding.kind),
    ['ready_to_settle'],
  );
  equal(report.clean, true);
  equal(report.chain?.walletClaims, 1);
  const status = await ledger.claimStatus(ledgerClaimId(paid.claim));
  equal(status.ok && status.value.status.state, 'settled');
  say('7. The chain, the ledger and the partner agreed, and the claim was settled. The wallet');
  say('   payment has no partner, so it was only counted.');
  say(`\nProgram: \`${program}\` on ${local ? 'a local validator' : 'devnet'}.`);
  if (local) return;
  await writeFile(
    keyPath('last-run'),
    JSON.stringify({ allowance: allowance.address, partnerClaim: paid.claim, mint: mint.address }),
    { mode: 0o600 },
  );
}

const reportPrinted = z.object({
  clean: z.boolean(),
  findings: z.array(z.object({ kind: z.string() })),
  chain: z.object({ walletClaims: z.number() }).optional(),
});
type Printed = z.infer<typeof reportPrinted>;

/** The real command, as an operator runs it. */
async function reconciled(from: number, to: number, env: Record<string, string>): Promise<Printed> {
  const { DATABASE_URL = '', PARTNER_URL = '', PARTNER_ATTESTER = '' } = env;
  const args = ['--from', `${from}`, '--to', `${to}`, '--chain', '--apply', '--format', 'json'];
  const child = startScript(
    '../../../reconciliation/src/main.ts',
    args,
    { DATABASE_URL, PARTNER_URL, PARTNER_ATTESTER },
    'pipe',
  );
  let printed = '';
  child.process.stdout?.on('data', (chunk: Buffer) => (printed += chunk.toString()));
  await finished(child);
  return reportPrinted.parse(JSON.parse(printed));
}

try {
  await main();
  if (!local) {
    const output = fileURLToPath(new URL('../../../../docs/devnet-run.md', import.meta.url));
    await writeFile(output, `${page.join('\n')}\n`);
  }
} finally {
  for (const cleanup of cleanups.toReversed()) await cleanup();
}

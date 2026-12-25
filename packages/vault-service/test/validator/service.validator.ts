// The service against the built program: chain-mode partner, Temporal and Postgres. Local only.
import * as vault from '@allowance-vault/client';
import { PgEventStore } from '@allowance-vault/events/chain';
import { createPgLedger, createPgLedgerReader, createPgPool } from '@allowance-vault/ledger';
import { generateWebhookSecret, MockPartnerClient } from '@allowance-vault/mock-partner';
import {
  chainScope,
  createPayoutWorker,
  declineSignal,
  ledgerClaimId,
  payoutWorkflowId,
} from '@allowance-vault/payout-workflow';
import type { Address } from '@solana/kit';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDatabase } from '../../../events/test/support/database.js';
import { startTemporal } from '../../../payout-workflow/test/support/harness.js';
import { createExpireSender } from '../../src/infrastructure/expire-sender.js';
import { createVaultPartner } from '../../src/infrastructure/partner.js';
import { PgDetailsStore } from '../../src/infrastructure/pg/pg-details-store.js';
import {
  DETAILS,
  freePort,
  FUNDED,
  startScript,
  startWorld,
  until,
  USDC,
  type Child,
} from './world.js';

const RATE = '8469';
/** Far better than the partner will quote, so it asks the family, who say no. */
const DECLINED_RATE = '9000';

let world: Awaited<ReturnType<typeof startWorld>>;
let env: TestWorkflowEnvironment;
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let pool: ReturnType<typeof createPgPool>;
let main: Awaited<ReturnType<typeof world.createAllowance>>;
let stranger: typeof main;
let serviceEnv: Record<string, string>;
let service: Child;
let partner: Awaited<ReturnType<typeof startPartner>>;
const webhookSecret = generateWebhookSecret();
const ports = { partner: 0, webhook: 0 };

async function startPartner(outcome: 'paid' | 'failed') {
  const stop = new AbortController();
  const made = createVaultPartner({
    rpcUrl: world.url,
    usdcMint: world.mint,
    settlement: world.settlement,
    attester: world.attester,
    feePayer: world.partnerFees,
    port: ports.partner,
    webhookSecret,
    webhookUrl: `http://127.0.0.1:${ports.webhook}/webhooks/partner`,
    outcome,
    intervalMs: 300,
  });
  const running = made.run(stop.signal);
  return {
    payouts: () => made.partner.store.listPayouts(),
    async stop() {
      stop.abort();
      await running;
    },
  };
}

const startService = () => startScript('./service-process.ts', [], serviceEnv);

/** A worker without the chain on the default queue, as another process might run one. */
async function startStranger(): Promise<void> {
  const worker = await createPayoutWorker({
    connection: env.nativeConnection,
    ledger: createPgLedger(pool),
    partner: new MockPartnerClient({ baseUrl: serviceEnv['PARTNER_URL'] ?? '', timeoutMs: 5_000 }),
    currentScopeFor: ({ scope }) => scope,
  });
  const running = worker.run();
  stopStranger = async () => {
    worker.shutdown();
    await running;
  };
}
let stopStranger = async (): Promise<void> => undefined;

async function entry(...args: string[]): Promise<void> {
  const child = startScript('../../src/main.ts', args, serviceEnv);
  await until('the entry to end', async () => child.process.exitCode !== null);
  expect(child.output()).toBe('');
  expect(child.process.exitCode).toBe(0);
}

const ledger = () => createPgLedger(pool);
const reserveOf = (claim: Address) => createPgLedgerReader(pool).claimReserve(ledgerClaimId(claim));
const stateOf = async (claim: Address) => {
  const status = await ledger().claimStatus(ledgerClaimId(claim));
  return status.ok ? status.value.status.state : null;
};
const summary = () => ledger().periodSummary(chainScope(main.address, 0n));
const handleOf = (claim: Address) =>
  env.client.workflow.getHandle(payoutWorkflowId(ledgerClaimId(claim)));
const payoutsFor = async (claim: Address) =>
  (await partner.payouts()).filter((payout) => payout.reference === claim);

const storing = (confirmedRate: string) => (claimAddress: Address, salt: Uint8Array) =>
  new PgDetailsStore(pool).put({ claimAddress, details: DETAILS, salt, confirmedRate });

async function paidAndConfirmed(claim: Address): Promise<void> {
  await handleOf(claim).result();
  await until(
    'the confirmation on chain',
    async () => (await world.claimState(claim)) === vault.ClaimState.PartnerConfirmed,
  );
}

beforeAll(async () => {
  [world, env, database] = await Promise.all([
    startWorld(),
    startTemporal(),
    createTestDatabase({ migrated: false }),
  ]);
  const databaseUrl = database.pool.options.connectionString ?? '';
  const oldTransaction = await world.setUpCluster();
  [ports.partner, ports.webhook] = await Promise.all([freePort(), freePort()]);
  serviceEnv = {
    DATABASE_URL: databaseUrl,
    RPC_URL: world.url,
    GENESIS_HASH: await world.rpc.getGenesisHash().send(),
    USDC_MINT: world.mint,
    OLD_TRANSACTION: oldTransaction,
    TEMPORAL_ADDRESS: env.address,
    TEMPORAL_NAMESPACE: 'default',
    PARTNER_URL: `http://127.0.0.1:${ports.partner}`,
    PARTNER_ATTESTER: world.attester.address,
    PARTNER_SETTLEMENT: world.settlement,
    FEE_PAYER_KEY_FILE: world.keyPath('expiry-fees'),
    MOCK_PARTNER_WEBHOOK_SECRET: webhookSecret,
    WEBHOOK_PORT: String(ports.webhook),
  };
  await entry('migrate');
  pool = createPgPool(databaseUrl);
  [main, stranger] = await Promise.all([world.createAllowance(1n), world.createAllowance(2n)]);
  await entry('track', main.address);
  await world.waitForAge(oldTransaction);
  partner = await startPartner('paid');
  await startStranger();
  service = startService();
}, 180_000);

afterAll(async () => {
  await service?.kill();
  await stopStranger();
  await partner?.stop();
  await pool?.end();
  await database?.drop();
  await env?.teardown();
  await world?.stop();
});

describe('payouts start from the chain', () => {
  beforeEach(({ onTestFailed }) => {
    onTestFailed(() => console.error(service.output().slice(-4_000)));
  });

  it('pays a claim: ledger, partner and chain show the same amount', async () => {
    const amount = 120n * USDC;
    const claim = await world.requestClaim(main, 0n, amount, storing(RATE));

    await until('the payout', async () => (await stateOf(claim)) !== null);
    await paidAndConfirmed(claim);

    const [payout, ...rest] = await payoutsFor(claim);
    expect(rest).toEqual([]);
    expect(payout).toMatchObject({ amount: String(amount), status: 'paid' });
    expect((await summary()).released).toBe(amount);
    expect(await world.balanceOf(world.settlement)).toBe(amount);
    expect((await vault.fetchClaim(world.rpc, claim)).data.amount).toBe(amount);
  });

  it('pays once when the service is killed after the capture', async () => {
    const amount = 70n * USDC;
    const claim = await world.requestClaim(main, 1n, amount, storing(RATE));

    await until(
      'the capture',
      async () => (await world.claimState(claim)) === vault.ClaimState.Released,
    );
    await service.kill();
    expect(await stateOf(claim)).not.toBe('paid');
    service = startService();
    await paidAndConfirmed(claim);

    expect(await payoutsFor(claim)).toHaveLength(1);
    expect((await summary()).released).toBe(190n * USDC);
    expect(await world.balanceOf(world.settlement)).toBe(190n * USDC);
  });

  it('holds the reserve of a declined rate until the claim ends on chain', async () => {
    const amount = 90n * USDC;
    const claim = await world.requestClaim(main, 2n, amount, storing(DECLINED_RATE));
    await until('the hold', async () => (await stateOf(claim)) === 'fx_hold');

    const expire = createExpireSender({ rpc: world.cluster, feePayer: world.expiryFees });
    const expired = { allowance: main.address, address: claim };
    expect(await expire(expired, undefined)).toBe('too_early');
    await handleOf(claim).signal(declineSignal);
    await until('the decline', async () => (await stateOf(claim)) === 'failed');
    expect(await reserveOf(claim)).toBe(amount);

    await world.cancelClaim(main, claim);
    expect(await expire(expired, undefined)).toBe('already_ended');
    await handleOf(claim).result();

    expect(await reserveOf(claim)).toBe(0n);
    const transactions = await payoutsFor(claim);
    expect(transactions).toEqual([]);
    expect((await summary()).released).toBe(190n * USDC);
  });

  it('returns the USDC, then the reserve, when the partner fails the INR', async () => {
    await partner.stop();
    partner = await startPartner('failed');
    const amount = 60n * USDC;
    const claim = await world.requestClaim(main, 3n, amount, storing(RATE));

    await until('the payout', async () => (await stateOf(claim)) !== null);
    await handleOf(claim).result();

    expect(await world.claimState(claim)).toBe(vault.ClaimState.Refunded);
    expect(await world.balanceOf(main.vaultAccount)).toBe(FUNDED - 190n * USDC);
    expect(await stateOf(claim)).toBe('failed');
    expect(await reserveOf(claim)).toBe(0n);
    expect(await payoutsFor(claim)).toMatchObject([{ status: 'failed' }]);
  });

  it('pays nothing to a stranger`s allowance or a foreign attester`s route', async () => {
    await partner.stop();
    partner = await startPartner('paid');
    const theirs = await world.requestClaim(stranger, 0n, 50n * USDC, storing(RATE));
    const foreign = await world.requestClaim(
      main,
      4n,
      40n * USDC,
      storing(RATE),
      main.foreignRoute,
    );
    const store = new PgEventStore(pool);
    await until('the claim to be read', async () => (await store.claimEvents(foreign)).length > 0);
    // Long enough for several passes.
    await new Promise((resolve) => setTimeout(resolve, 6_000));

    for (const claim of [theirs, foreign]) {
      expect(await stateOf(claim)).toBeNull();
      await expect(handleOf(claim).describe()).rejects.toThrow('not found');
    }
    expect(await partner.payouts()).toEqual([]);
    expect(await store.claimEvents(theirs)).toEqual([]);
  });

  it('stops cleanly when told to', async () => {
    expect(await service.stop()).toBe(0);
  });
});

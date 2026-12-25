// The actions with the chain as the third side: real Postgres, Temporal and mock partner; the
// chain's facts and the workflow's view of the chain are in memory.
import { randomUUID } from 'node:crypto';
import {
  createPgLedger,
  createPgLedgerReader,
  createPgPool,
  migrate,
  type Ledger,
} from '@allowance-vault/ledger';
import { createMockPartner, MockPartnerClient } from '@allowance-vault/mock-partner';
import {
  CHAIN_TASK_QUEUE,
  chainScope,
  createPayoutWorker,
  ledgerClaimId,
  reversalWorkflowId,
} from '@allowance-vault/payout-workflow';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { fakeChain } from '../../../payout-workflow/test/support/chain.js';
import { reconcileAndAct } from '../../src/application/apply-actions.js';
import type { ChainClaim } from '../../src/domain/chain.js';
import { createHttpStatementSource } from '../../src/infrastructure/http-statement-source.js';
import { createTemporalReversalStarter } from '../../src/infrastructure/temporal-reversal-starter.js';
import { newAddress } from '../support/lives.js';
import { createDatabase, dropDatabase } from '../support/sql.js';

const AMOUNT = 1_234_567n;
const MARGIN = 20 * 60_000;
const baseUrl = process.env['DATABASE_URL'] ?? 'postgres://vault:vault@127.0.0.1:54329/vault_test';

let env: TestWorkflowEnvironment;
let adminPool: ReturnType<typeof createPgPool>;
let pool: ReturnType<typeof createPgPool>;
let ledger: Ledger;
let dbName: string;

beforeAll(async () => {
  const path = process.env['TEMPORAL_CLI_PATH'];
  env = await TestWorkflowEnvironment.createLocal(
    path ? { server: { executable: { type: 'existing-path', path } } } : {},
  );
  adminPool = createPgPool(baseUrl);
}, 180_000);
afterAll(async () => {
  await env?.teardown();
  await adminPool?.end();
});
beforeEach(async () => {
  dbName = `chain_test_${randomUUID().replaceAll('-', '')}`;
  await adminPool.query(createDatabase(dbName));
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  pool = createPgPool(url.href);
  await migrate(pool);
  ledger = createPgLedger(pool);
});
afterEach(async () => {
  await pool.end();
  await adminPool.query(dropDatabase(dbName));
});

/** One claim on chain, released, and booked as paid. */
async function setup() {
  const partner = createMockPartner({ mode: 'strong', newPayoutId: () => `po_${randomUUID()}` });
  const source = createHttpStatementSource({
    baseUrl: 'http://partner.test',
    fetch: async (url, init) => partner.app.request(url, init),
  });
  const claimAddress = newAddress();
  const allowance = newAddress();
  const claimId = ledgerClaimId(claimAddress);
  const scope = chainScope(allowance, 0n);
  const record = { claimId, scope, currency: 'USDC', amount: AMOUNT } as const;
  const posting = (key: string) => ({ ...record, idempotencyKey: key });
  await ledger.fundAllowance({ ...posting(randomUUID()), amount: 10_000_000n });
  await ledger.openClaim(record);
  await ledger.reserveClaim(posting(`reserve:${claimId}`));
  await ledger.applyClaimEvent(claimId, { type: 'reserved' });
  const response = await partner.app.request('/payouts', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'Idempotency-Key': `payout:${claimId}` },
    body: JSON.stringify({
      amount: AMOUNT.toString(),
      currency: 'USDC',
      reference: claimAddress,
      metadata: { claimId: claimAddress },
    }),
  });
  const payoutId = z.object({ id: z.string() }).parse(await response.json()).id;
  await ledger.settleClaim(posting(`settle:${claimId}:${payoutId}`));
  await ledger.applyClaimEvent(claimId, { type: 'partner_paid', receiptVerified: true });

  const now = Date.now();
  const onChain: ChainClaim = {
    claimAddress,
    claimId,
    allowance,
    amount: AMOUNT,
    requestedAt: now - 3_000,
    releasedAt: now - 2_000,
    confirmedAt: null,
    payoutFailedAt: null,
    refundedAt: null,
    uncapturedAt: null,
  };
  const window = { from: now - MARGIN, to: now + 60_000 };
  const reader = createPgLedgerReader(pool);
  const reconciled = (change: Partial<ChainClaim> | 'without the chain' = {}, queue?: string) =>
    reconcileAndAct(
      {
        source,
        reader,
        now: () => window.to + MARGIN,
        ledgerWriter: ledger,
        startReversal: createTemporalReversalStarter(
          env.client.workflow,
          queue === undefined ? {} : { chainTaskQueue: queue },
        ),
        chain:
          change === 'without the chain'
            ? undefined
            : {
                ledger: reader,
                source: {
                  facts: async () => ({
                    allowances: [{ address: allowance, trusted: true, matchedAt: window.to + 1 }],
                    claims: [{ ...onChain, ...change }],
                    walletClaims: 0,
                  }),
                },
              },
      },
      window,
      { apply: true },
    );
  const state = async () => {
    const view = await ledger.claimStatus(claimId);
    return view.ok ? view.value.status.state : view.error.kind;
  };
  return { partner, claimAddress, claimId, scope, payoutId, reconciled, state };
}

describe('reconcile --chain --apply', { timeout: 60_000 }, () => {
  it('settles a claim the chain, the ledger and the partner agree on', async () => {
    const s = await setup();
    const run = await s.reconciled();
    expect(run.report.findings.map((f) => f.kind)).toEqual(['ready_to_settle']);
    expect(run.actions).toMatchObject([
      { type: 'settle', claimAddress: s.claimAddress, outcome: 'done' },
    ]);
    expect(await s.state()).toBe('settled');
  });

  it.each([
    ['the chain lacks the release', { releasedAt: null }],
    ['the chain shows a refund', { refundedAt: Date.now() }],
    ['the chain is not asked', 'without the chain'],
  ] as const)('does not settle when %s', async (_name, change) => {
    const s = await setup();
    expect((await s.reconciled(change)).actions).toEqual([]);
    expect(await s.state()).toBe('paid');
  });

  it('starts a missed reversal on the chain queue, which waits for the refund', async () => {
    const s = await setup();
    await s.partner.reversePayout(s.payoutId, 'bank_return');
    const chain = fakeChain();
    const worker = await createPayoutWorker({
      connection: env.nativeConnection,
      taskQueue: CHAIN_TASK_QUEUE,
      ledger,
      partner: new MockPartnerClient({ baseUrl: 'http://partner.test', timeoutMs: 5_000 }),
      chainClaims: chain.chainClaims,
      claimDetails: chain.claimDetails,
      currentScopeFor: ({ scope }) => scope,
    });
    const handle = env.client.workflow.getHandle(reversalWorkflowId(s.payoutId));

    await worker.runUntil(async () => {
      const run = await s.reconciled();
      expect(run.actions).toMatchObject([
        { type: 'start_reversal', claimAddress: s.claimAddress, outcome: 'done' },
      ]);
      // It has asked the chain and found no refund.
      const deadline = Date.now() + 30_000;
      while (chain.asked() === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(chain.asked()).toBeGreaterThan(0);
      expect((await handle.describe()).status.name).toBe('RUNNING');
      expect(await s.state()).toBe('paid');

      chain.end(s.claimAddress, 'refunded');
      await handle.result();
    });

    expect(await s.state()).toBe('reversed');
    expect(await ledger.periodSummary(s.scope)).toMatchObject({ refunded: AMOUNT, released: 0n });
  });
});

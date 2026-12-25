import { createPgLedger, createPgPool, migrate, type Ledger } from '@allowance-vault/ledger';
import { generateWebhookSecret, type Payout } from '@allowance-vault/mock-partner';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import {
  bundleWorkflowCode,
  DefaultLogger,
  Runtime,
  type WorkflowBundle,
} from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWebhookReceiver } from '../../src/infrastructure/webhook-receiver.js';
import {
  payoutWorkflowId,
  reversalWorkflowId,
  workflowsPath,
} from '../../src/infrastructure/temporal.js';
import {
  payoutStatusQuery,
  payoutWorkflow,
  reversalWorkflow,
} from '../../src/application/workflows.js';
import { NEEDS_ATTENTION } from '../../src/domain/payout.js';
import { chainCase, fakeChain, PERIOD_CAP, type ChainCase } from '../support/chain.js';
import {
  CONFIRMED_RATE,
  FAST,
  databaseUrl,
  scenario,
  startTemporal,
  type ScenarioOptions,
} from '../support/harness.js';
import { paidPayout, reversedPayout, signedWebhook } from '../support/webhook.js';

// A webhook names a claim on chain by its address; its reversal is booked only after the chain
// shows the refund.

let env: TestWorkflowEnvironment;
let bundle: WorkflowBundle;
let pool: ReturnType<typeof createPgPool>;
let ledger: Ledger;
const warnings: { message: string; claimId: unknown }[] = [];
const WAITING = 'reversal still waiting for the refund on chain';
const secret = generateWebhookSecret();

beforeAll(async () => {
  Runtime.install({
    logger: new DefaultLogger('WARN', ({ message, meta }) =>
      warnings.push({ message, claimId: meta?.['claimId'] }),
    ),
  });
  env = await startTemporal();
  bundle = await bundleWorkflowCode({ workflowsPath, logger: new DefaultLogger('ERROR') });
  pool = createPgPool(databaseUrl);
  await migrate(pool);
  ledger = createPgLedger(pool);
}, 180_000);

afterAll(async () => {
  await env?.teardown();
  await pool?.end();
});

const TIMING = { ...FAST, notFoundWindowMs: 500 };

function setup(options: Partial<ScenarioOptions> = {}) {
  const chain = fakeChain();
  const t = scenario({
    env,
    bundle,
    ledger,
    partner: { mode: 'strong' },
    chainClaims: chain.chainClaims,
    claimDetails: chain.claimDetails,
    ...options,
  });
  const alerts: string[] = [];
  const receiver = createWebhookReceiver({
    secret,
    ledger,
    workflows: env.client.workflow,
    taskQueue: t.taskQueue,
    timing: TIMING,
    alert: (kind) => alerts.push(kind),
  });
  const post = async (payout: Payout): Promise<number> => {
    const signed = signedWebhook(secret, payout);
    const response = await receiver.request('/webhooks/partner', {
      method: 'POST',
      body: signed.body,
      headers: signed.headers,
    });
    return response.status;
  };
  return { ...t, chain, post, alerts };
}

async function start(taskQueue: string, c: ChainCase): Promise<void> {
  await env.client.workflow.start(payoutWorkflow, {
    workflowId: payoutWorkflowId(c.claim.claimId),
    taskQueue,
    args: [
      {
        claim: c.claim,
        confirmedRatePaisePerUsdc: CONFIRMED_RATE,
        timing: FAST,
        chain: { claimAddress: c.address, periodCap: PERIOD_CAP },
      },
    ],
  });
}

const payoutOf = (c: ChainCase) => env.client.workflow.getHandle(payoutWorkflowId(c.claim.claimId));

async function until(ready: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function stateOf(c: ChainCase): Promise<string> {
  const status = await ledger.claimStatus(c.claim.claimId);
  if (!status.ok) throw new Error(status.error.kind);
  return status.value.status.state;
}

async function refundsOf(c: ChainCase): Promise<number> {
  const { rows } = await pool.query(
    "SELECT count(*)::int AS n FROM ledger.transactions WHERE claim_id = $1 AND kind = 'refund'",
    [c.claim.claimId],
  );
  return rows[0]?.n;
}

describe('chain mode: webhooks', { timeout: 60_000 }, () => {
  it('a reversal before the refund waits, warns once and books once', async () => {
    const t = setup();
    const c = chainCase();
    const reversed = reversedPayout(c.address, c.claim.amount, 'bank_return', 'po_chain_early');
    const worker = await t.newWorker();

    await worker.runUntil(async () => {
      await start(t.taskQueue, c);
      await payoutOf(c).result();
      expect(await t.post(reversed)).toBe(200);
      await until(() => warnings.some((w) => w.message === WAITING));
      expect(await t.post(reversed)).toBe(200);
      const asked = t.chain.asked();
      await until(() => t.chain.asked() >= asked + 3);
      expect(await stateOf(c)).toBe('paid');
      expect(await refundsOf(c)).toBe(0);

      t.chain.end(c.address, 'refunded');
      await env.client.workflow.getHandle(reversalWorkflowId('po_chain_early')).result();
      expect(await t.post(reversed)).toBe(200);
    });

    expect(await stateOf(c)).toBe('reversed');
    expect(await refundsOf(c)).toBe(1);
    expect(
      warnings.filter((w) => w.message === WAITING && w.claimId === c.claim.claimId),
    ).toHaveLength(1);
    expect(await ledger.periodSummary(c.claim.scope)).toMatchObject({
      released: 0n,
      unused: BigInt(PERIOD_CAP),
    });
  });

  it('a reversal after the refund books at once, and once', async () => {
    const t = setup();
    const c = chainCase();
    const reversed = reversedPayout(c.address, c.claim.amount, 'partner_recall', 'po_chain_late');
    const worker = await t.newWorker();

    await worker.runUntil(async () => {
      await start(t.taskQueue, c);
      await payoutOf(c).result();
      t.chain.end(c.address, 'refunded');
      expect(await t.post(reversed)).toBe(200);
      await env.client.workflow.getHandle(reversalWorkflowId('po_chain_late')).result();
      expect(await t.post(reversed)).toBe(200);
    });

    expect(await stateOf(c)).toBe('reversed');
    expect(await refundsOf(c)).toBe(1);
  });

  it('a payout first seen as reversed is settled, then reversed once', async () => {
    let down = true;
    const t = setup({ down: (kind) => down && kind !== 'quote' });
    const c = chainCase();
    const worker = await t.newWorker();

    await worker.runUntil(async () => {
      await start(t.taskQueue, c);
      await until(
        async () => (await payoutOf(c).query(payoutStatusQuery)).phase === 'payout_unknown',
      );
      const [payout] = await t.partner.store.listPayouts();
      const payoutId = payout?.id ?? '';
      await t.partner.reversePayout(payoutId, 'bank_return');
      t.chain.failNext(2);
      t.chain.end(c.address, 'refunded');
      expect(await t.post(reversedPayout(c.address, c.claim.amount, 'bank_return', payoutId))).toBe(
        200,
      );
      down = false;
      expect(await payoutOf(c).result()).toMatchObject({ outcome: 'paid' });
      await env.client.workflow.getHandle(reversalWorkflowId(payoutId)).result();
    });

    expect(await stateOf(c)).toBe('reversed');
    expect(await refundsOf(c)).toBe(1);
    expect(await ledger.periodSummary(c.claim.scope)).toMatchObject({
      reserved: 0n,
      released: 0n,
      unused: BigInt(PERIOD_CAP),
    });
  });

  it('refuses a claim id that is not its address`s, before waiting for any refund', async () => {
    const t = setup();
    const c = chainCase();
    const other = chainCase();
    const worker = await t.newWorker();

    const failure = await worker.runUntil(async () => {
      await start(t.taskQueue, c);
      await payoutOf(c).result();
      const [payout] = await t.partner.store.listPayouts();
      const payoutId = payout?.id ?? '';
      // Neither address shows a refund: a run that waited for one would never end.
      const handle = await env.client.workflow.start(reversalWorkflow, {
        workflowId: reversalWorkflowId(payoutId),
        taskQueue: t.taskQueue,
        args: [
          {
            claimId: c.claim.claimId,
            payoutId,
            reason: 'bank_return',
            timing: TIMING,
            chain: { claimAddress: other.address },
          },
        ],
      });
      return handle.result().then(
        () => undefined,
        (error: unknown) => error,
      );
    });

    expect(failure).toMatchObject({ cause: { cause: { type: NEEDS_ATTENTION.input } } });
    expect(await stateOf(c)).toBe('paid');
    expect(await refundsOf(c)).toBe(0);
  });

  it('refuses a webhook that names a claim on chain by the ledger`s id', async () => {
    const t = setup();
    const c = chainCase();
    const worker = await t.newWorker();
    const reversed = reversedPayout(c.claim.claimId, c.claim.amount, 'bank_return', 'po_by_uuid');

    await worker.runUntil(async () => {
      await start(t.taskQueue, c);
      await payoutOf(c).result();
      expect(await t.post(reversed)).toBe(200);
      await expect(
        env.client.workflow.getHandle(reversalWorkflowId('po_by_uuid')).describe(),
      ).rejects.toThrow('not found');
    });

    expect(await stateOf(c)).toBe('paid');
    expect(t.alerts).toContain('not_claim_id');
  });

  it('a `paid` webhook naming the address reaches the payout workflow', async () => {
    let down = true;
    const t = setup({ down: (kind) => down && kind !== 'quote' });
    const c = chainCase();
    const worker = await t.newWorker();

    await worker.runUntil(async () => {
      await start(t.taskQueue, c);
      await until(
        async () => (await payoutOf(c).query(payoutStatusQuery)).phase === 'payout_unknown',
      );
      const [payout] = await t.partner.store.listPayouts();
      expect(payout).toBeDefined();
      const paid = paidPayout(c.address, c.claim.amount, payout?.id);
      expect(await t.post(paid)).toBe(503);
      down = false;
      expect(await payoutOf(c).result()).toMatchObject({ outcome: 'paid' });
      expect(await t.post(paid)).toBe(200);
    });

    const status = await ledger.claimStatus(c.claim.claimId);
    expect(status.ok && status.value.status).toEqual({ state: 'paid', receiptVerified: true });
  });

  it('a signed `paid` for a claim waiting to be released keeps the reserve', async () => {
    const t = setup({ partner: { mode: 'strong', outcome: 'failed' } });
    const c = chainCase();
    const worker = await t.newWorker();

    await worker.runUntil(async () => {
      await start(t.taskQueue, c);
      await until(
        async () => (await payoutOf(c).query(payoutStatusQuery)).phase === 'awaiting_chain',
      );
      expect(await t.post(paidPayout(c.address, c.claim.amount, 'po_after_failed'))).toBe(200);
      t.chain.end(c.address, 'refunded');
      await expect(payoutOf(c).result()).rejects.toThrow('Workflow execution failed');
    });

    expect(await ledger.periodSummary(c.claim.scope)).toMatchObject({
      reserved: BigInt(c.claim.amount),
    });
  });
});

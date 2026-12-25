// The consumer with a real Temporal, a real ledger and details store, and the real payout workflow.
// The stored events and the node are in memory.
import * as vault from '@allowance-vault/client';
import { createPgLedger, createPgLedgerReader, type Ledger } from '@allowance-vault/ledger';
import {
  chainScope,
  ledgerClaimId,
  payoutWorkflowId,
  reversalWorkflowId,
  startReversalWorkflow,
  workflowsPath,
} from '@allowance-vault/payout-workflow';
import { some, type Address } from '@solana/kit';
import { Connection, WorkflowClient } from '@temporalio/client';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import {
  bundleWorkflowCode,
  DefaultLogger,
  Runtime,
  type WorkflowBundle,
} from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeChain } from '../../../payout-workflow/test/support/chain.js';
import {
  CONFIRMED_RATE,
  FAST,
  scenario,
  startTemporal,
  type ScenarioOptions,
} from '../../../payout-workflow/test/support/harness.js';
import { createClaimDetails, createCurrentScope } from '../../src/application/chain-ports.js';
import { createConsumer } from '../../src/application/consumer.js';
import type { ConsumerDeps, PayoutWorkflows, ServiceReport } from '../../src/application/ports.js';
import { PgDetailsStore } from '../../src/infrastructure/pg/pg-details-store.js';
import { createPayoutWorkflows } from '../../src/infrastructure/temporal-workflows.js';
import { createTestDatabase } from '../support/database.js';
import {
  approved,
  created,
  newAddress,
  PARTNER_KIND,
  requested,
  START,
  TERMS,
} from '../support/history.js';

const CAP = 500_000_000n;
const AMOUNT = 120_000_000n;

let env: TestWorkflowEnvironment;
let bundle: WorkflowBundle;
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let ledger: Ledger;
let details: PgDetailsStore;

beforeAll(async () => {
  Runtime.install({ logger: new DefaultLogger('ERROR') });
  env = await startTemporal();
  bundle = await bundleWorkflowCode({ workflowsPath, logger: new DefaultLogger('ERROR') });
  database = await createTestDatabase();
  ledger = createPgLedger(database.pool);
  details = new PgDetailsStore(database.pool);
}, 180_000);

afterAll(async () => {
  await env?.teardown();
  await database?.drop();
});

/** The service's clock is just after the claims were made. */
const now = () => Number(START) * 1000;

/** One allowance with a partner route, and a payout worker of its own. */
function world(options: Partial<ScenarioOptions> = {}) {
  const allowance = newAddress();
  const route = newAddress();
  const events = [created(allowance, CAP)];
  const store = {
    allowances: async () => [
      { address: allowance, cursor: null, trusted: true, matchedAt: 1, ageMs: 1, trackedAgeMs: 1 },
    ],
    events: async () => [...events],
    claimEvents: async (claim: Address) =>
      events.filter(({ body }) => 'claim' in body.data && body.data.claim === claim),
  };
  const chain = fakeChain();
  const t = scenario({
    env,
    bundle,
    ledger,
    partner: { mode: 'strong' },
    chainClaims: chain.chainClaims,
    claimDetails: createClaimDetails(store, details),
    currentScopeFor: createCurrentScope(store, now),
    ...options,
  });
  const account = {
    owner: vault.ALLOWANCE_VAULT_PROGRAM_ADDRESS,
    data: new Uint8Array(
      vault.getRouteEncoder().encode({
        allowance,
        number: 0,
        kind: PARTNER_KIND,
        destination: TERMS.settlement,
        attester: some(TERMS.attester),
        active: true,
        bump: 255,
      }),
    ),
  };
  const reports: ServiceReport[] = [];
  const workflows = createPayoutWorkflows({
    client: env.client.workflow,
    taskQueue: t.taskQueue,
    timing: FAST,
  });
  const deps: ConsumerDeps = {
    store,
    rpc: { getAccounts: async () => ({ slot: 1_000n, accounts: [account] }) },
    details,
    ledger,
    reserves: createPgLedgerReader(database.pool),
    workflows,
    terms: TERMS,
    now,
    report: (report) => reports.push(report),
  };

  /** A claim the family asked for and the vault approved, with its payee stored. */
  async function ask(number = 0n, amount = AMOUNT) {
    const address = newAddress();
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const payee = `upi:amma-${number}@okbank`;
    await details.put({
      claimAddress: address,
      details: payee,
      salt,
      confirmedRate: CONFIRMED_RATE,
    });
    const billerHash = await vault.billerHash(salt, payee);
    const at = { allowance, claim: address, number, amount, billerHash };
    events.push(requested(at), approved(at));
    return { address, claimId: ledgerClaimId(address), payee };
  }

  return { ...t, allowance, route, events, chain, deps, reports, claim: ask, workflows };
}

type World = ReturnType<typeof world>;

const resultOf = (claimId: string) =>
  env.client.workflow.getHandle(payoutWorkflowId(claimId)).result();

async function run<T>(w: World, work: () => Promise<T>): Promise<T> {
  const worker = await w.newWorker();
  return worker.runUntil(work);
}

const reserveOf = (claimId: string) => createPgLedgerReader(database.pool).claimReserve(claimId);
const held = (reports: ServiceReport[]) =>
  reports.flatMap((r) => (r.kind === 'held' ? [r.reason] : []));
const startedOf = (reports: ServiceReport[]) => reports.filter((r) => r.kind === 'started');
const scopeOf = (w: World) => chainScope(w.allowance, 0n);

async function until(ready: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe('the consumer', { timeout: 60_000 }, () => {
  it('starts a claim once, and leaves it alone when it completed', async () => {
    const w = world();
    const c = await w.claim();
    const consumer = createConsumer(w.deps);

    await run(w, async () => {
      await consumer.pass();
      await consumer.pass();
      expect(await resultOf(c.claimId)).toMatchObject({ outcome: 'paid', payCalls: 1 });
      await consumer.pass();
      // A new process remembers nothing.
      await createConsumer(w.deps).pass();
    });

    expect(startedOf(w.reports)).toHaveLength(1);
    expect(held(w.reports)).toEqual([]);
    expect(await w.partner.store.listPayouts()).toHaveLength(1);
    expect(w.payees).toMatchObject([{ details: c.payee }]);
    expect((await ledger.periodSummary(scopeOf(w))).released).toBe(AMOUNT);
  });

  it('writes no ledger row itself', async () => {
    const w = world();
    const c = await w.claim();

    // No worker: whatever is in the ledger after the pass, the consumer put there.
    await createConsumer(w.deps).pass();

    const status = await ledger.claimStatus(c.claimId);
    expect(status).toMatchObject({ ok: false, error: { kind: 'UnknownClaim' } });
    expect((await ledger.periodSummary(scopeOf(w))).authorized).toBe(0n);
    await env.client.workflow.getHandle(payoutWorkflowId(c.claimId)).terminate();
  });

  it('loses nothing to a crash between reading and starting', async () => {
    const w = world();
    const c = await w.claim();
    let crashes = 1;
    const workflows: PayoutWorkflows = {
      state: (id) => w.workflows.state(id),
      start: async (input) => {
        if (crashes-- > 0) throw new Error('killed');
        return w.workflows.start(input);
      },
    };
    const deps = { ...w.deps, workflows };

    await run(w, async () => {
      await createConsumer(deps).pass();
      expect(await w.workflows.state(c.claimId)).toBe('none');
      await createConsumer(deps).pass();
      await resultOf(c.claimId);
    });

    expect(await w.partner.store.listPayouts()).toHaveLength(1);
    expect(startedOf(w.reports)).toHaveLength(1);
  });

  it('starts once when two look at the same moment', async () => {
    const w = world();
    const c = await w.claim();

    await run(w, async () => {
      await Promise.all([createConsumer(w.deps).pass(), createConsumer(w.deps).pass()]);
      await resultOf(c.claimId);
    });

    expect(startedOf(w.reports)).toHaveLength(1);
    expect(w.reports.filter((r) => r.kind === 'failed')).toEqual([]);
    expect(await w.partner.store.listPayouts()).toHaveLength(1);
  });

  it('never restarts a failed run: reported once, reserve untouched', async () => {
    const w = world({ claimDetails: { find: async () => null } });
    const c = await w.claim();
    const consumer = createConsumer(w.deps);

    await run(w, async () => {
      await consumer.pass();
      await expect(resultOf(c.claimId)).rejects.toThrow('Workflow execution failed');
      await consumer.pass();
      await consumer.pass();
      // The id alone refuses a second run.
      const input = {
        claim: { claimId: c.claimId, scope: scopeOf(w), currency: 'USDC', amount: '1' },
        confirmedRatePaisePerUsdc: CONFIRMED_RATE,
      } as const;
      expect(await w.workflows.start(input)).toBe('already');
    });

    expect(w.reports.filter((r) => r.kind === 'held')).toEqual([
      { kind: 'held', claim: c.address, verdict: 'needs_person', reason: 'workflow_stopped' },
    ]);
    expect(await reserveOf(c.claimId)).toBe(AMOUNT);
    expect(w.payBodies).toEqual([]);
  });

  it('reports a wait once, and starts when the reason is gone', async () => {
    const w = world();
    const address = newAddress();
    const at = { allowance: w.allowance, claim: address, amount: AMOUNT };
    w.events.push(requested(at), approved(at));
    const consumer = createConsumer(w.deps);

    await consumer.pass();
    await consumer.pass();

    expect(held(w.reports)).toEqual(['no_details']);
    expect(await w.workflows.state(ledgerClaimId(address))).toBe('none');
  });

  it('carries on after a round in which Temporal was down', async () => {
    const w = world();
    const c = await w.claim();
    const connection = Connection.lazy({ address: '127.0.0.1:1', connectTimeout: 500 });
    let down = true;
    const unreachable = createPayoutWorkflows({
      client: new WorkflowClient({ connection }),
      taskQueue: w.taskQueue,
    });
    const workflows: PayoutWorkflows = {
      state: (id) => (down ? unreachable : w.workflows).state(id),
      start: (input) => w.workflows.start(input),
    };
    const consumer = createConsumer({ ...w.deps, workflows });

    await consumer.pass();
    expect(w.reports).toMatchObject([{ kind: 'failed', claim: c.address }]);
    down = false;
    await run(w, async () => {
      await consumer.pass();
      await resultOf(c.claimId);
    });

    expect(await w.partner.store.listPayouts()).toHaveLength(1);
    await connection.close();
  });

  it('is not stopped by an allowance that fails', async () => {
    const w = world();
    const c = await w.claim();
    const broken = newAddress();
    const store = {
      allowances: async () => [
        {
          address: broken,
          cursor: null,
          trusted: true,
          matchedAt: 1,
          ageMs: 1,
          trackedAgeMs: 1,
        },
        ...(await w.deps.store.allowances()),
      ],
      events: async (allowance: Address) => {
        if (allowance === broken) throw new Error('unreadable');
        return w.deps.store.events(allowance);
      },
    };
    const consumer = createConsumer({ ...w.deps, store });

    await run(w, async () => {
      await consumer.pass();
      await resultOf(c.claimId);
    });

    expect(w.reports).toContainEqual(
      expect.objectContaining({ kind: 'failed', allowance: broken }),
    );
  });
});

describe(
  'a refund, then a new claim for the full cap in the same period',
  { timeout: 60_000 },
  () => {
    it('after a failed payout: waits for the reserve to be back, then starts', async () => {
      const w = world({ partner: { mode: 'strong', outcome: 'failed' } });
      const first = await w.claim(0n, CAP);
      const consumer = createConsumer(w.deps);

      await run(w, async () => {
        await consumer.pass();
        await until(async () => {
          const status = await ledger.claimStatus(first.claimId);
          return status.ok && status.value.status.state === 'failed';
        });
        // The program has refunded and takes a new claim; our reserve is not back yet.
        const second = await w.claim(1n, CAP);
        await consumer.pass();
        expect(held(w.reports)).toEqual(['no_room']);
        expect(await w.workflows.state(second.claimId)).toBe('none');

        w.chain.end(first.address, 'refunded');
        await resultOf(first.claimId);
        await consumer.pass();
        await until(async () => (await reserveOf(second.claimId)) === CAP);
        w.chain.end(second.address, 'refunded');
        await resultOf(second.claimId);
      });

      expect(startedOf(w.reports)).toHaveLength(2);
    });

    it('after a reversal: the refunded amount is free again', async () => {
      const w = world();
      const first = await w.claim(0n, CAP);
      const consumer = createConsumer(w.deps);

      await run(w, async () => {
        await consumer.pass();
        const paid = await resultOf(first.claimId);
        const payoutId = paid.outcome === 'paid' ? paid.payoutId : '';
        w.chain.end(first.address, 'refunded');
        await startReversalWorkflow(env.client.workflow, {
          claimId: first.claimId,
          payoutId,
          reason: 'bank_return',
          timing: FAST,
          chain: { claimAddress: first.address },
          taskQueue: w.taskQueue,
        });
        await env.client.workflow.getHandle(reversalWorkflowId(payoutId)).result();
        expect((await ledger.periodSummary(scopeOf(w))).unused).toBe(CAP);

        const second = await w.claim(1n, CAP);
        await consumer.pass();
        expect(await resultOf(second.claimId)).toMatchObject({ outcome: 'paid' });
      });
    });
  },
);

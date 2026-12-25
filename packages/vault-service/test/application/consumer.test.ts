// The consumer with a real Temporal, a real ledger and details store, and the real payout workflow.
// The stored events and the node are in memory.
import * as vault from '@allowance-vault/client';
import { createPgLedger, createPgLedgerReader, type Ledger } from '@allowance-vault/ledger';
import {
  chainScope,
  createPayoutWorker,
  ledgerClaimId,
  payoutWorkflowId,
  reversalWorkflowId,
  startReversalWorkflow,
  workflowsPath,
} from '@allowance-vault/payout-workflow';
import { MockPartnerClient } from '@allowance-vault/mock-partner';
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
import {
  CHAIN_TASK_QUEUE,
  createPayoutWorkflows,
} from '../../src/infrastructure/temporal-workflows.js';
import { createTestDatabase } from '../support/database.js';
import {
  approved,
  created,
  event,
  LENGTH,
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
    currentScopeFor: createCurrentScope(store),
    ...options,
  });
  const account: { readonly owner: Address; readonly data: Uint8Array } = {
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
  /** What the node answers, and what it was asked for. */
  const node = { slot: 1_000n, account, asked: [] as unknown[] };
  const deps: ConsumerDeps = {
    store,
    rpc: {
      getAccounts: async (_addresses, asked) => {
        node.asked.push(asked);
        return { slot: node.slot, accounts: [node.account] };
      },
    },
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

  return { ...t, allowance, route, events, chain, node, deps, reports, claim: ask, workflows };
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
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const payee = 'upi:late@okbank';
    const billerHash = await vault.billerHash(salt, payee);
    const at = { allowance: w.allowance, claim: address, amount: AMOUNT, billerHash };
    w.events.push(requested(at), approved(at));
    const consumer = createConsumer(w.deps);

    await run(w, async () => {
      await consumer.pass();
      await consumer.pass();
      expect(held(w.reports)).toEqual(['no_details']);
      expect(await w.workflows.state(ledgerClaimId(address))).toBe('none');

      const confirmedRate = CONFIRMED_RATE;
      await details.put({ claimAddress: address, details: payee, salt, confirmedRate });
      await consumer.pass();
      expect(await resultOf(ledgerClaimId(address))).toMatchObject({ outcome: 'paid' });
    });

    expect(startedOf(w.reports)).toHaveLength(1);
  });

  it('asks for the route no older than the approval, and starts nothing on an older answer', async () => {
    const w = world();
    const c = await w.claim();
    w.node.slot = 99n;

    await createConsumer(w.deps).pass();

    expect(w.node.asked).toEqual([{ minContextSlot: 100n }]);
    expect(w.reports).toMatchObject([{ kind: 'failed', claim: c.address }]);
    expect(await w.workflows.state(c.claimId)).toBe('none');
  });

  it('starts nothing on a route account that is not the program`s', async () => {
    const w = world();
    const c = await w.claim();
    w.node.account = { ...w.node.account, owner: newAddress() };

    await createConsumer(w.deps).pass();

    expect(held(w.reports)).toEqual(['route_not_ours']);
    expect(await w.workflows.state(c.claimId)).toBe('none');
  });

  it('still notices a release after the route was disabled', async () => {
    const w = world();
    const c = await w.claim();
    const data = new Uint8Array(w.node.account.data);
    // `active` is the byte before the bump.
    data[data.length - 2] = 0;
    w.node.account = { ...w.node.account, data };
    const consumer = createConsumer(w.deps);

    await consumer.pass();
    w.events.push(event(w.allowance, 'ClaimReleased', { claim: c.address }, 200n));
    await consumer.pass();

    expect(held(w.reports)).toEqual(['released_without_us']);
  });

  it.each([
    ['ClaimReleased', ['released_without_us']],
    ['ClaimCancelled', []],
  ] as const)('starts nothing when a %s is stored between the two reads', async (name, reasons) => {
    const w = world();
    const c = await w.claim();
    let reads = 0;
    const store = {
      ...w.deps.store,
      events: async (allowance: Address) => {
        const found = await w.deps.store.events(allowance);
        reads += 1;
        if (reads === 1) w.events.push(event(w.allowance, name, { claim: c.address }, 200n));
        return found;
      },
    };

    await createConsumer({ ...w.deps, store }).pass();

    expect(held(w.reports)).toEqual(reasons);
    expect(await w.workflows.state(c.claimId)).toBe('none');
  });

  it('still reports a release stored after the rules had changed', async () => {
    const w = world();
    const c = await w.claim();
    w.events.push(
      event(w.allowance, 'RulesTightened', { cap: CAP, time: START, rulesVersion: 2n }),
    );
    const consumer = createConsumer(w.deps);

    await consumer.pass();
    expect(held(w.reports)).toEqual([]);
    w.events.push(event(w.allowance, 'ClaimReleased', { claim: c.address }, 200n));
    await consumer.pass();

    expect(held(w.reports)).toEqual(['released_without_us']);
  });

  it('reports a failure once until that claim succeeds again, and none caused by the stop', async () => {
    const w = world();
    await w.claim();
    const consumer = createConsumer(w.deps);
    const failures = () => w.reports.filter((r) => r.kind === 'failed').length;
    w.node.slot = 99n;

    await consumer.pass();
    await consumer.pass();
    expect(failures()).toBe(1);

    w.node.slot = 1_000n;
    w.node.account = { ...w.node.account, owner: newAddress() };
    await consumer.pass();
    w.node.slot = 99n;
    await consumer.pass();
    expect(failures()).toBe(2);

    const stop = new AbortController();
    const stopping = createConsumer({
      ...w.deps,
      rpc: {
        getAccounts: async () => {
          stop.abort();
          throw new Error('aborted');
        },
      },
    });
    await stopping.pass(stop.signal);
    expect(failures()).toBe(2);
  });

  it('keeps its own queue: a worker without the chain on the default one gets nothing', async () => {
    const w = world({ taskQueue: CHAIN_TASK_QUEUE });
    const c = await w.claim();
    const connection = env.nativeConnection;
    const plain = await createPayoutWorker({
      connection,
      workflowBundle: bundle,
      ledger,
      // It must never be asked: nothing may reach this worker.
      partner: new MockPartnerClient({ baseUrl: 'http://mock-partner.test', timeoutMs: 1_000 }),
      currentScopeFor: ({ scope }) => scope,
    });
    const workflows = createPayoutWorkflows({ client: env.client.workflow, timing: FAST });

    await plain.runUntil(() =>
      run(w, async () => {
        await createConsumer({ ...w.deps, workflows }).pass();
        expect(await resultOf(c.claimId)).toMatchObject({ outcome: 'paid' });
      }),
    );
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

    // The program's give_back: the cap comes back only if the refund is in the claim's own period,
    // whenever the reversal is booked here.
    it.each([
      ['in the claim`s period', START + 1n, CAP],
      ['in a later one', START + LENGTH, 0n],
    ])('after a reversal of a refund made %s', async (_when, time, unused) => {
      const w = world();
      const first = await w.claim(0n, CAP);
      const consumer = createConsumer(w.deps);

      await run(w, async () => {
        await consumer.pass();
        const paid = await resultOf(first.claimId);
        const payoutId = paid.outcome === 'paid' ? paid.payoutId : '';
        const refund = { claim: first.address, time };
        w.events.push(event(w.allowance, 'ClaimRefunded', refund, 200n));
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
        expect((await ledger.periodSummary(scopeOf(w))).unused).toBe(unused);
      });
    });
  },
);

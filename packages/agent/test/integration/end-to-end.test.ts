/** E1 to E3: the real workflow on a Temporal dev server, paying the mock partner. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveMockPartner } from '@allowance-vault/mock-partner';
import { payoutWorkflowId, workflowsPath } from '@allowance-vault/payout-workflow';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import {
  bundleWorkflowCode,
  DefaultLogger,
  Runtime,
  type WorkflowBundle,
} from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FAST,
  scenario,
  startTemporal,
  startWorkerProcess,
  type ScenarioOptions,
  type WorkerProcess,
} from '../../../payout-workflow/test/support/harness.js';
import { createTemporalPayoutStarter } from '../../src/infrastructure/temporal-starter.js';
import { FUNDED, useService, type Sender } from '../support/service-world.js';

const { ledger, sender } = useService();

let env: TestWorkflowEnvironment;
let bundle: WorkflowBundle;
let bundleDir: string | undefined;
let bundlePath: string;

beforeAll(async () => {
  Runtime.install({ logger: new DefaultLogger('ERROR') });
  env = await startTemporal();
  bundle = await bundleWorkflowCode({ workflowsPath, logger: new DefaultLogger('ERROR') });
  bundleDir = await mkdtemp(join(tmpdir(), 'agent-bundle-'));
  bundlePath = join(bundleDir, 'workflows.js');
  await writeFile(bundlePath, bundle.code);
}, 180_000);

afterAll(async () => {
  await env?.teardown();
  if (bundleDir) await rm(bundleDir, { recursive: true, force: true });
});

/** A sender whose payouts really start, on a task queue of its own. */
async function live(partner: ScenarioOptions['partner']) {
  const t = scenario({ env, bundle, ledger, partner, timing: { ...FAST, submitTimeoutMs: 2_000 } });
  const s = await sender();
  const fake = s.deps.starter.start.bind(s.deps.starter);
  const real = createTemporalPayoutStarter({
    client: env.client.workflow,
    taskQueue: t.taskQueue,
    timing: { ...FAST, submitTimeoutMs: 2_000 },
  });
  s.deps.starter.start = async (payout) => {
    await fake(payout);
    return real.start(payout);
  };
  return { t, s };
}

const resultOf = (claimId: string) =>
  env.client.workflow.getHandle(payoutWorkflowId(claimId)).result();

async function expectPaidOnce(
  t: ReturnType<typeof scenario>,
  s: Sender,
  claimId: string,
  amount: bigint,
) {
  expect(await t.partner.store.listPayoutsByReference(claimId)).toHaveLength(1);
  const summary = await ledger.periodSummary(s.scope);
  expect(summary).toMatchObject({ released: amount, reserved: 0n, unused: FUNDED - amount });
  const status = await ledger.claimStatus(claimId);
  expect(['paid', 'settled']).toContain(status.ok ? status.value.status.state : status.error.kind);
}

describe('end to end', { timeout: 60_000 }, () => {
  it('E1 an auto proposal is paid once and reduces the cap once', async () => {
    const { t, s } = await live({ mode: 'strong' });
    const worker = await t.newWorker();
    await worker.runUntil(async () => {
      // A first payout needs approval; its repeat two days later is `auto`.
      const first = await s.permitted(111_111n);
      await resultOf(first.claimId);
      s.clock.offset = 2 * 86_400_000;
      const auto = await s.submit(s.message(222_222n));
      expect(auto).toMatchObject({ state: 'permitted', reasons: [], start: 'started' });
      const claimId = auto.claimId ?? '';
      await resultOf(claimId);
      expect(await t.partner.store.listPayoutsByReference(claimId)).toHaveLength(1);
      const status = await ledger.claimStatus(claimId);
      expect(status.ok && status.value.status.state).toBe('paid');
      expect(await ledger.periodSummary(s.scope)).toMatchObject({
        released: 333_333n,
        reserved: 0n,
        unused: FUNDED - 333_333n,
      });
    });
  });

  it('E2 approve, kill the worker, start another: exactly one payout', async () => {
    const { t, s } = await live({ mode: 'strong', timeout: 'hang' });
    const http = await serveMockPartner(t.partner);
    let first: WorkerProcess | undefined;
    let claimId = '';
    try {
      first = await startWorkerProcess({
        env,
        taskQueue: t.taskQueue,
        bundlePath,
        partnerUrl: http.baseUrl,
      });
      ({ claimId } = await s.permitted(456_789n));
      await expect
        .poll(async () => (await t.partner.store.listPayoutsByReference(claimId)).length, {
          timeout: 15_000,
          interval: 50,
        })
        .toBe(1);
      await first.kill();
      const second = await t.newWorker();
      await second.runUntil(async () => {
        await s.service.resume(s.senderId);
        await resultOf(claimId);
      });
    } finally {
      await first?.kill();
      await http.close();
    }
    await expectPaidOnce(t, s, claimId, 456_789n);
  });

  it('E3 a double submit and a double approve pay exactly once', async () => {
    const { t, s } = await live({ mode: 'strong' });
    const worker = await t.newWorker();
    await worker.runUntil(async () => {
      const request = s.message(345_678n);
      const [a, b] = await Promise.all([s.submit(request, 'twice'), s.submit(request, 'twice')]);
      expect(a.proposalId).toBe(b.proposalId);
      const waiting = await s.submit(request, 'twice');
      const approvals = await Promise.all([s.approve(waiting), s.approve(waiting)]);
      expect(approvals.filter((r) => r.ok)).toHaveLength(1);
      const claimId = (await s.receiptOf(a.proposalId)).decisions.at(-1)?.claimId ?? '';
      await resultOf(claimId);
      await s.service.resume(s.senderId);
      expect(s.starter.calls).toHaveLength(1);
      await expectPaidOnce(t, s, claimId, 345_678n);
    });
  });
});

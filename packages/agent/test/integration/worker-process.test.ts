/** The real worker process, with the real CLI beside it. */
import { serveMockPartner, createMockPartner } from '@allowance-vault/mock-partner';
import { payoutWorkflowId } from '@allowance-vault/payout-workflow';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTemporal } from '../../../payout-workflow/test/support/harness.js';
import { runCli, startWorker, useOwnDatabase } from '../support/processes.js';
import { useService } from '../support/service-world.js';

const url = useOwnDatabase();
const { sender } = useService(url);
const partner = createMockPartner({ mode: 'strong' });

let env: TestWorkflowEnvironment;
let http: Awaited<ReturnType<typeof serveMockPartner>>;
beforeAll(async () => {
  env = await startTemporal();
  http = await serveMockPartner(partner);
}, 180_000);
afterAll(async () => {
  await http?.close();
  await env?.teardown();
});

const settings = () => ({
  DATABASE_URL: url,
  PARTNER_URL: http.baseUrl,
  TEMPORAL_ADDRESS: env.address,
  TEMPORAL_NAMESPACE: env.namespace ?? 'default',
});

describe('worker process', { timeout: 90_000 }, () => {
  it('W8 says ready, and exits 0 within 10 s of SIGTERM', async () => {
    const worker = await startWorker(settings());
    const code = await worker.stop(10_000);
    expect(code).toBe(0);
    // Node may print a dependency's deprecation warning; none of our own failure lines.
    expect(worker.stderr()).not.toMatch(/failed|maintenance/);
  });

  it('C7 runs a claim whose start failed, exactly once, when started by hand', async () => {
    // Its first tick runs at once, before this claim exists; the next is a minute away.
    const worker = await startWorker(settings());
    try {
      const s = await sender();
      s.starter.reply = 'throw';
      const claim = await s.permitted(444_444n);
      const claims = () => runCli(['claims', '--sender', s.senderId], settings());
      expect((await claims()).stdout).toMatch(new RegExp(`not_started.*${claim.claimId}`));

      const args = ['start', '--sender', s.senderId, '--proposal', claim.proposalId];
      expect((await runCli(args, settings())).code).toBe(0);
      await env.client.workflow.getHandle(payoutWorkflowId(claim.claimId)).result();

      expect(await partner.store.listPayoutsByReference(claim.claimId)).toHaveLength(1);
      const after = await claims();
      expect(after.stdout).toMatch(new RegExp(`past +paid.*${claim.claimId}`));
      expect(after.code).toBe(0);
    } finally {
      await worker.stop();
    }
  });
});

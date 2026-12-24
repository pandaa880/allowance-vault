import { randomUUID } from 'node:crypto';
import {
  createPgLedger,
  createPgLedgerReader,
  createPgPool,
  migrate,
  type Ledger,
} from '@allowance-vault/ledger';
import { createMockPartner, MockPartnerClient } from '@allowance-vault/mock-partner';
import { createPayoutWorker, reversalWorkflowId } from '@allowance-vault/payout-workflow';
import { WorkflowNotFoundError } from '@temporalio/client';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  applyActions,
  reconcileAndAct,
  type ReversalStarter,
} from '../../src/application/apply-actions.js';
import { runDemo } from '../../src/demo-scenario.js';
import { exitCodeFor } from '../../src/domain/plan-actions.js';
import { createHttpStatementSource } from '../../src/infrastructure/http-statement-source.js';
import { createTemporalReversalStarter } from '../../src/infrastructure/temporal-reversal-starter.js';
import { createDatabase, dropDatabase, ledgerRowCounts } from '../support/sql.js';

const AMOUNT = 1_234_567n;
const MARGIN = 60_000;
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
  dbName = `apply_test_${randomUUID().replaceAll('-', '')}`;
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

function setup() {
  const partner = createMockPartner({
    mode: 'strong',
    newPayoutId: () => `po_${randomUUID()}`,
  });
  const source = createHttpStatementSource({
    baseUrl: 'http://partner.test',
    fetch: async (url, init) => partner.app.request(url, init),
  });
  const taskQueue = `apply-${randomUUID()}`;
  const window = { from: Date.now() - MARGIN, to: Date.now() + MARGIN };
  const startReversal: ReversalStarter = createTemporalReversalStarter(env.client.workflow, {
    taskQueue,
  });
  const applyDeps = { ledger, reader: createPgLedgerReader(pool), startReversal };

  const paidClaim = async ({ verified = true, partnerAmount = AMOUNT } = {}) => {
    const scope = `period-${randomUUID()}`;
    const claimId = randomUUID();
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
        amount: partnerAmount.toString(),
        currency: 'USDC',
        reference: claimId,
        metadata: { claimId },
      }),
    });
    const payoutId = z.object({ id: z.string() }).parse(await response.json()).id;
    await ledger.settleClaim(posting(`settle:${claimId}:${payoutId}`));
    await ledger.applyClaimEvent(claimId, { type: 'partner_paid', receiptVerified: verified });
    return { claimId, scope, payoutId };
  };

  const reconciled = (apply: boolean) =>
    reconcileAndAct(
      {
        source,
        reader: createPgLedgerReader(pool),
        now: () => window.to + MARGIN,
        ledgerWriter: ledger,
        startReversal,
      },
      window,
      { apply },
    );

  const newWorker = (workerLedger: Ledger = ledger) =>
    createPayoutWorker({
      connection: env.nativeConnection,
      taskQueue,
      ledger: workerLedger,
      partner: new MockPartnerClient({
        baseUrl: 'http://partner.test',
        timeoutMs: 5_000,
        fetch: async (url, init) => partner.app.fetch(new Request(url, init)),
      }),
      currentScopeFor: (record) => record.scope,
    });

  return { partner, paidClaim, reconciled, applyDeps, startReversal, newWorker };
}

const stateOf = async (claimId: string) => {
  const view = await ledger.claimStatus(claimId);
  return view.ok ? view.value.status.state : view.error.kind;
};
const counts = async () => (await pool.query(ledgerRowCounts)).rows[0];
const result = (payoutId: string) =>
  env.client.workflow.getHandle(reversalWorkflowId(payoutId)).result();
const outcomes = (run: { readonly actions: readonly object[] }) =>
  run.actions.map((action) => ('outcome' in action ? action.outcome : 'planned'));

describe(
  'reconcile --apply over Postgres, Temporal and the mock partner',
  { timeout: 60_000 },
  () => {
    it('A1 the default run writes nothing and starts no workflow', async () => {
      const s = setup();
      await s.paidClaim();
      const reversed = await s.paidClaim();
      await s.partner.reversePayout(reversed.payoutId, 'bank_return');
      const before = await counts();
      const run = await s.reconciled(false);
      expect(run.actions.map((a) => a.type).toSorted()).toEqual(['settle', 'start_reversal']);
      expect(await counts()).toEqual(before);
      await expect(
        env.client.workflow.getHandle(reversalWorkflowId(reversed.payoutId)).describe(),
      ).rejects.toThrow(WorkflowNotFoundError);
    });

    it('A2 A3 settles a verified match once, journal rows unchanged', async () => {
      const s = setup();
      const { claimId } = await s.paidClaim();
      const before = await counts();
      expect(outcomes(await s.reconciled(true))).toEqual(['done']);
      expect(await stateOf(claimId)).toBe('settled');
      const after = await counts();
      expect(after).toEqual({ ...before, transitions: before.transitions + 1 });
      const second = await s.reconciled(true);
      expect(second.actions).toEqual([]);
      expect(exitCodeFor(second.actions)).toBe(0);
      expect(await counts()).toEqual(after);
    });

    it('A3 the same actions applied twice report already', async () => {
      const s = setup();
      await s.paidClaim();
      const { actions } = await s.reconciled(false);
      await applyActions(actions, s.applyDeps);
      expect(await applyActions(actions, s.applyDeps)).toMatchObject([{ outcome: 'already' }]);
    });

    it('A4 an unverified match stays paid and is still reported', async () => {
      const s = setup();
      const { claimId } = await s.paidClaim({ verified: false });
      const run = await s.reconciled(true);
      expect(run.actions).toEqual([]);
      expect(run.report.findings.map((f) => f.kind)).toEqual(['unverified_receipt']);
      expect(await stateOf(claimId)).toBe('paid');
    });

    it('A6 starts the missed reversal once; refunded once', async () => {
      const s = setup();
      const { claimId, scope, payoutId } = await s.paidClaim();
      await s.partner.reversePayout(payoutId, 'bank_return');
      const worker = await s.newWorker();
      await worker.runUntil(async () => {
        expect(outcomes(await s.reconciled(true))).toEqual(['done']);
        await result(payoutId);
        expect((await s.reconciled(true)).actions).toEqual([]);
      });
      expect(await stateOf(claimId)).toBe('reversed');
      expect(await ledger.periodSummary(scope)).toMatchObject({ refunded: AMOUNT, released: 0n });
    });

    it('A7 a reversal already running or finished is not repeated', async () => {
      const s = setup();
      const { claimId, scope, payoutId } = await s.paidClaim();
      await s.partner.reversePayout(payoutId, 'bank_return');
      const { actions } = await s.reconciled(false);
      // What the webhook receiver does, before this run acts.
      await s.startReversal({ claimId, payoutId, reason: 'bank_return' });
      const running = await s.reconciled(true);
      expect(outcomes(running)).toEqual(['already']);
      expect(exitCodeFor(running.actions)).toBe(0);
      const worker = await s.newWorker();
      await worker.runUntil(async () => {
        await result(payoutId);
        const finished = await applyActions(actions, s.applyDeps);
        expect(finished).toMatchObject([{ outcome: 'already' }]);
      });
      expect(await ledger.periodSummary(scope)).toMatchObject({ refunded: AMOUNT, released: 0n });
    });

    it('A7 a completed workflow that booked no refund fails the run', async () => {
      const s = setup();
      const { payoutId } = await s.paidClaim();
      await s.partner.reversePayout(payoutId, 'bank_return');
      // A worker whose ledger claims success and writes nothing.
      const worker = await s.newWorker({
        ...ledger,
        reverseClaim: async () => ({
          ok: true,
          value: { status: 'created', recordedAs: 'reversed', restored: true },
        }),
      });
      await worker.runUntil(async () => {
        expect(outcomes(await s.reconciled(true))).toEqual(['done']);
        await result(payoutId);
      });
      const again = await s.reconciled(true);
      expect(outcomes(again)).toEqual(['failed']);
      expect(exitCodeFor(again.actions)).toBe(1);
    });

    it('A8 a reversal of a settled claim is one adjustment, and the next report is clean', async () => {
      const s = setup();
      const { claimId, payoutId } = await s.paidClaim();
      await s.reconciled(true);
      await s.partner.reversePayout(payoutId, 'partner_recall');
      const worker = await s.newWorker();
      await worker.runUntil(async () => {
        expect(outcomes(await s.reconciled(true))).toEqual(['done']);
        await result(payoutId);
      });
      const next = await s.reconciled(true);
      expect(next.report.findings).toEqual([]);
      expect(next.actions).toEqual([]);
      expect(await stateOf(claimId)).toBe('settled');
      const adjustments = await ledger.claimAdjustments(claimId);
      expect(adjustments.ok && adjustments.value.map((a) => a.reason)).toEqual(['partner_recall']);
    });

    it('A12 a claim changed since the report fails alone', async () => {
      const s = setup();
      const changed = await s.paidClaim();
      const other = await s.paidClaim();
      const { actions } = await s.reconciled(false);
      await ledger.reverseClaim({
        claimId: changed.claimId,
        partnerPayoutId: changed.payoutId,
        currentScope: changed.scope,
        adjustmentReason: 'bank_return',
      });
      // The failing action goes first, whatever the claim ids, so the other has to run after it.
      const failingFirst = actions.toSorted(
        (a, b) => Number(b.claimId === changed.claimId) - Number(a.claimId === changed.claimId),
      );
      const results = await applyActions(failingFirst, s.applyDeps);
      expect(results).toMatchObject([
        { claimId: changed.claimId, outcome: 'failed', failure: 'IllegalTransition' },
        { claimId: other.claimId, outcome: 'done' },
      ]);
      expect(await stateOf(other.claimId)).toBe('settled');
      expect(exitCodeFor(results)).toBe(1);
    });

    it('A13 the demo names the injected mismatch and apply leaves that claim alone', async () => {
      const demo = await runDemo(pool);
      expect(demo.before.report.findings).toContainEqual(
        expect.objectContaining({ kind: 'amount_mismatch', claimId: demo.mismatched }),
      );
      expect(demo.applied.actions).toMatchObject([
        { type: 'settle', claimId: demo.matching, outcome: 'done' },
      ]);
      expect(await stateOf(demo.matching)).toBe('settled');
      expect(await stateOf(demo.mismatched)).toBe('paid');
    });
  },
);

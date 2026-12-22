import { randomUUID } from 'node:crypto';
import {
  createPgLedger,
  createPgLedgerReader,
  createPgPool,
  migrate,
} from '@allowance-vault/ledger';
import { createMockPartner } from '@allowance-vault/mock-partner';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { runReconciliation } from '../../src/application/run-reconciliation.js';
import { toJson } from '../../src/domain/render.js';
import {
  createHttpStatementSource,
  StatementError,
} from '../../src/infrastructure/http-statement-source.js';
import { createDatabase, dropDatabase, ledgerRowCounts } from '../support/sql.js';

const AMOUNT = 1_234_567n;
const baseUrl = process.env['DATABASE_URL'] ?? 'postgres://vault:vault@localhost:54329/vault_test';

let adminPool: ReturnType<typeof createPgPool>;
let pool: ReturnType<typeof createPgPool>;
let dbName: string;

beforeAll(() => {
  adminPool = createPgPool(baseUrl);
});
afterAll(async () => {
  await adminPool.end();
});

/** A database per test: a report reads every booking in its window, so it can be asserted whole. */
beforeEach(async () => {
  dbName = `reconcile_test_${randomUUID().replaceAll('-', '')}`;
  await adminPool.query(createDatabase(dbName));
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  pool = createPgPool(url.href);
  await migrate(pool);
});
afterEach(async () => {
  await pool.end();
  await adminPool.query(dropDatabase(dbName));
});

/** Margin for the difference between this process's clock and the database's. */
const MARGIN = 60_000;

/** One partner of its own, over the real ledger; the window is around now. */
function setup() {
  const ledger = createPgLedger(pool);
  let payouts = 0;
  let clock: number | undefined;
  const run = randomUUID();
  const partner = createMockPartner({
    mode: 'strong',
    admin: true,
    now: () => clock ?? Date.now(),
    newPayoutId: () => `po_${run}_${++payouts}`,
  });
  const source = createHttpStatementSource({
    baseUrl: 'http://partner.test',
    fetch: async (url, init) => partner.app.request(url, init),
  });
  const window = { from: Date.now() - MARGIN, to: Date.now() + MARGIN };

  const pay = async (claimId: string): Promise<string> => {
    const response = await partner.app.request('/payouts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': `payout:${claimId}` },
      body: JSON.stringify({
        amount: AMOUNT.toString(),
        currency: 'USDC',
        reference: claimId,
        metadata: { claimId },
      }),
    });
    return z.object({ id: z.string() }).parse(await response.json()).id;
  };

  /** A claim reserved, settled in the journal and `paid`, under the payout id `send` returns. */
  const bookedClaim = async (send: (claimId: string) => Promise<string>) => {
    const scope = `period-${randomUUID()}`;
    const claimId = randomUUID();
    const record = { claimId, scope, currency: 'USDC', amount: AMOUNT } as const;
    const posting = (key: string) => ({ ...record, idempotencyKey: key });
    await ledger.fundAllowance({ ...posting(randomUUID()), amount: 10_000_000n });
    await ledger.openClaim(record);
    await ledger.reserveClaim(posting(`reserve:${claimId}`));
    await ledger.applyClaimEvent(claimId, { type: 'reserved' });
    const payoutId = await send(claimId);
    await ledger.settleClaim(posting(`settle:${claimId}:${payoutId}`));
    await ledger.applyClaimEvent(claimId, { type: 'partner_paid', receiptVerified: true });
    return { claimId, scope, payoutId };
  };

  return {
    ledger,
    partner,
    window,
    bookedClaim,
    paidClaim: () => bookedClaim(pay),
    at: (ms: number): void => {
      clock = ms;
    },
    reconcile: () =>
      runReconciliation(
        // A clock past the window, so the window counts as closed.
        { source, ledger: createPgLedgerReader(pool), now: () => window.to + MARGIN },
        window,
      ),
  };
}

const NOTHING = { settled: 0, reversed: 0, inProgress: [] };

describe('reconciliation over Postgres and the mock partner', () => {
  it('M1 a paid and matching claim is ready_to_settle', async () => {
    const s = setup();
    const { claimId, payoutId } = await s.paidClaim();
    const report = await s.reconcile();
    expect(report.findings).toEqual([
      {
        kind: 'ready_to_settle',
        claimId,
        payoutId,
        ledgerAmount: AMOUNT,
        ledgerCurrency: 'USDC',
        statementAmount: AMOUNT,
        statementCurrency: 'USDC',
      },
    ]);
    expect(report.clean).toBe(true);
    expect(report.matched).toEqual(NOTHING);
  });

  it('M2 a claim booked with no line at the partner is missing_at_partner', async () => {
    const s = setup();
    const { claimId } = await s.bookedClaim(async () => 'po_never_sent');
    const report = await s.reconcile();
    expect(report.findings.map((f) => [f.kind, f.claimId])).toEqual([
      ['missing_at_partner', claimId],
    ]);
    expect(report.clean).toBe(false);
    expect(report.matched).toEqual(NOTHING);
  });

  it('M4 a payout created hours before from is matched by the lookback', async () => {
    const s = setup();
    s.at(s.window.from - 3 * 60 * 60 * 1000);
    await s.paidClaim();
    const report = await s.reconcile();
    expect(report.findings.map((f) => f.kind)).toEqual(['ready_to_settle']);
    expect(report.clean).toBe(true);
    expect(report.matched).toEqual(NOTHING);
  });

  it('M5 a reversal is reversal_not_booked until the refund is posted', async () => {
    const s = setup();
    const { claimId, scope, payoutId } = await s.paidClaim();
    await s.partner.reversePayout(payoutId, 'bank_return');
    const before = await s.reconcile();
    expect(before.findings.map((f) => f.kind)).toEqual(['reversal_not_booked']);
    expect(before.clean).toBe(false);
    const reversed = await s.ledger.reverseClaim({
      claimId,
      partnerPayoutId: payoutId,
      currentScope: scope,
      adjustmentReason: 'bank_return',
    });
    expect(reversed.ok).toBe(true);
    const after = await s.reconcile();
    expect(after.findings).toEqual([]);
    expect(after.clean).toBe(true);
    expect(after.matched).toEqual({ settled: 0, reversed: 1, inProgress: [] });
  });

  it('M6 two runs give the same report and write no row', async () => {
    const s = setup();
    await s.paidClaim();
    await s.partner.app.request('/payouts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': 'stray' },
      body: JSON.stringify({
        amount: '5',
        currency: 'USDC',
        reference: 'stray',
        metadata: { claimId: 'stray' },
      }),
    });
    const before = (await pool.query(ledgerRowCounts)).rows;
    const first = await s.reconcile();
    const second = await s.reconcile();
    expect(toJson(second)).toBe(toJson(first));
    expect((await pool.query(ledgerRowCounts)).rows).toEqual(before);
    expect(first.findings.map((f) => f.kind).toSorted()).toEqual([
      'missing_in_ledger',
      'ready_to_settle',
    ]);
    expect(first.clean).toBe(false);
    expect(first.matched).toEqual(NOTHING);
  });

  it('M7 a malformed line rejects the run', async () => {
    const source = createHttpStatementSource({
      baseUrl: 'http://partner.test',
      fetch: async () => new Response('{"type":"payout"}\n'),
    });
    await expect(
      runReconciliation(
        { source, ledger: createPgLedgerReader(pool), now: () => 120_000 },
        { from: 0, to: 1 },
      ),
    ).rejects.toThrow(StatementError);
  });
});

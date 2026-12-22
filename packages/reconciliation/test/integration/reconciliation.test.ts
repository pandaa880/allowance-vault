import { randomUUID } from 'node:crypto';
import {
  createPgLedger,
  createPgLedgerReader,
  createPgPool,
  migrate,
} from '@allowance-vault/ledger';
import { createMockPartner } from '@allowance-vault/mock-partner';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

/** A database of its own: a window over bookings must not see other suites' claims. */
const dbName = `reconcile_test_${randomUUID().replaceAll('-', '')}`;
const dbUrl = new URL(baseUrl);
dbUrl.pathname = `/${dbName}`;

let adminPool: ReturnType<typeof createPgPool>;
let pool: ReturnType<typeof createPgPool>;

beforeAll(async () => {
  adminPool = createPgPool(baseUrl);
  await adminPool.query(createDatabase(dbName));
  pool = createPgPool(dbUrl.href);
  await migrate(pool);
});
afterAll(async () => {
  await pool.end();
  await adminPool.query(dropDatabase(dbName));
  await adminPool.end();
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
    fetch: async (url) => partner.app.request(url),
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

  /** A claim reserved, paid by the partner, settled in the journal and `paid`. */
  const paidClaim = async () => {
    const scope = `period-${randomUUID()}`;
    const claimId = randomUUID();
    const record = { claimId, scope, currency: 'USDC', amount: AMOUNT } as const;
    const posting = (key: string) => ({ ...record, idempotencyKey: key });
    await ledger.fundAllowance({ ...posting(randomUUID()), amount: 10_000_000n });
    await ledger.openClaim(record);
    await ledger.reserveClaim(posting(`reserve:${claimId}`));
    await ledger.applyClaimEvent(claimId, { type: 'reserved' });
    const payoutId = await pay(claimId);
    await ledger.settleClaim(posting(`settle:${claimId}:${payoutId}`));
    await ledger.applyClaimEvent(claimId, { type: 'partner_paid', receiptVerified: true });
    return { claimId, scope, payoutId };
  };

  return {
    ledger,
    partner,
    window,
    paidClaim,
    at: (ms: number): void => {
      clock = ms;
    },
    reconcile: (overrides: Partial<typeof window> = {}) =>
      runReconciliation(
        { source, ledger: createPgLedgerReader(pool) },
        { ...window, ...overrides },
      ),
  };
}

/** Each test reads only its own claims: earlier tests' bookings show as missing here. */
const own = (
  report: Awaited<ReturnType<ReturnType<typeof setup>['reconcile']>>,
  claimIds: readonly string[],
) => report.findings.filter((f) => claimIds.includes(f.claimId));

describe('reconciliation over Postgres and the mock partner', () => {
  it('M1 a paid and matching claim is ready_to_settle', async () => {
    const s = setup();
    const { claimId, payoutId } = await s.paidClaim();
    const report = await s.reconcile();
    expect(own(report, [claimId])).toEqual([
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
  });

  it('M4 a payout created before from but booked inside it is matched by the lookback', async () => {
    const s = setup();
    s.at(s.window.from - 1_000);
    const { claimId } = await s.paidClaim();
    const report = await s.reconcile();
    expect(own(report, [claimId]).map((f) => f.kind)).toEqual(['ready_to_settle']);
  });

  it('M5 a reversal is reversal_not_booked until the refund is posted', async () => {
    const s = setup();
    const { claimId, scope, payoutId } = await s.paidClaim();
    await s.partner.reversePayout(payoutId, 'bank_return');
    expect(own(await s.reconcile(), [claimId]).map((f) => f.kind)).toEqual(['reversal_not_booked']);
    const reversed = await s.ledger.reverseClaim({
      claimId,
      partnerPayoutId: payoutId,
      currentScope: scope,
      adjustmentReason: 'bank_return',
    });
    expect(reversed.ok).toBe(true);
    expect(own(await s.reconcile(), [claimId])).toEqual([]);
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
    expect(own(first, ['stray']).map((f) => f.kind)).toEqual(['missing_in_ledger']);
  });

  it('M7 a malformed line rejects the run', async () => {
    const source = createHttpStatementSource({
      baseUrl: 'http://partner.test',
      fetch: async () => new Response('{"type":"payout"}\n'),
    });
    await expect(
      runReconciliation({ source, ledger: createPgLedgerReader(pool) }, { from: 0, to: 1 }),
    ).rejects.toThrow(StatementError);
  });
});

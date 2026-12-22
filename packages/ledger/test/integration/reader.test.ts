import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgLedger, createPgLedgerReader, createPgPool, migrate } from '../../src/index.js';
import { databaseUrl, databaseUrlFor } from '../support/db.js';
import { CLAIM, reversalFixtures, valueOf } from '../support/reversal-fixtures.js';
import { admin } from '../support/sql.js';

/** A database of its own: the window reads every claim settled in it. */
const dbName = `reader_test_${randomUUID().replaceAll('-', '')}`;

let adminPool: Pool;
let pool: Pool;

beforeAll(async () => {
  adminPool = createPgPool(databaseUrl);
  await adminPool.query(admin.createDatabase(dbName));
  pool = createPgPool(databaseUrlFor(dbName));
  await migrate(pool);
});
afterAll(async () => {
  await pool.end();
  await adminPool.query(admin.dropDatabase(dbName));
  await adminPool.end();
});

/** A paid claim settled under the key the reader takes the payout id from. */
async function settled(payoutId: string, key?: string) {
  const ledger = createPgLedger(pool);
  const fixtures = reversalFixtures(ledger);
  const claim = await fixtures.openedClaim();
  await fixtures.reserve(claim);
  valueOf(await ledger.settleClaim(claim.posting(key ?? `settle:${claim.claimId}:${payoutId}`)));
  valueOf(
    await ledger.applyClaimEvent(claim.claimId, { type: 'partner_paid', receiptVerified: true }),
  );
  return { claim, fixtures };
}

const read = (claimIds: readonly string[], bookedFrom = 0, bookedTo = 0) =>
  createPgLedgerReader(pool).claimFacts({ claimIds, bookedFrom, bookedTo });

describe('LedgerReader.claimFacts', () => {
  it('returns record, status, booked and refunded payouts of a claim', async () => {
    const { claim, fixtures } = await settled('po:with:colons');
    valueOf(await fixtures.reverse(claim, { partnerPayoutId: 'po:with:colons' }));
    const [facts] = await read([claim.claimId]);
    expect(facts).toEqual({
      record: { claimId: claim.claimId, scope: claim.scope, currency: 'USDC', amount: CLAIM },
      status: { state: 'reversed' },
      payouts: [{ payoutId: 'po:with:colons', bookedAt: expect.any(Number) }],
      refundedPayoutIds: ['po:with:colons'],
    });
  });

  it('leaves out unknown claims and reads an untouched one as requested', async () => {
    const claim = await reversalFixtures(createPgLedger(pool)).openedClaim();
    expect(await read([randomUUID(), claim.claimId])).toEqual([
      expect.objectContaining({ status: { state: 'requested' }, payouts: [] }),
    ]);
  });

  it('adds claims settled in [from, to), with exact edges', async () => {
    const { claim } = await settled('po_window');
    const [facts] = await read([claim.claimId]);
    const bookedAt = facts?.payouts[0]?.bookedAt ?? 0;
    const ids = async (from: number, to: number) =>
      (await read([], from, to)).map((f) => f.record.claimId);
    expect(await ids(bookedAt, bookedAt + 1)).toContain(claim.claimId);
    expect(await ids(bookedAt + 1, bookedAt + 2)).not.toContain(claim.claimId);
    expect(await ids(bookedAt - 1, bookedAt)).not.toContain(claim.claimId);
  });

  it('throws on a settle key that names no payout, rather than skip the posting', async () => {
    const { claim } = await settled('unused', randomUUID());
    await expect(read([claim.claimId])).rejects.toThrow('has no payout id in its key');
  });
});

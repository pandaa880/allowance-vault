import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgLedger, createPgLedgerReader, createPgPool, migrate } from '../../src/index.js';
import { databaseUrl, databaseUrlFor } from '../support/db.js';
import { CLAIM, reversalFixtures, valueOf } from '../support/reversal-fixtures.js';
import { ledgerQueries } from '../../src/infrastructure/pg/queries.js';
import { inRawTransaction, insertEntries, insertScopeWithAccounts } from '../support/raw.js';
import { admin, attacks } from '../support/sql.js';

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
      refunds: [{ payoutId: 'po:with:colons', bookedAt: expect.any(Number) }],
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

  it('adds claims refunded in the window, though settled before it', async () => {
    const { claim, fixtures } = await settled('po_refunded');
    // The refund must be booked in a later millisecond, or the settle alone would find the claim.
    await delay(5);
    valueOf(await fixtures.reverse(claim, { partnerPayoutId: 'po_refunded' }));
    const [facts] = await read([claim.claimId]);
    const refundedAt = facts?.refunds[0]?.bookedAt ?? 0;
    expect(refundedAt).toBeGreaterThan(facts?.payouts[0]?.bookedAt ?? refundedAt);
    const found = await read([], refundedAt, refundedAt + 1);
    expect(found.map((f) => f.record.claimId)).toContain(claim.claimId);
  });

  it('throws on a settle posting with no idempotency key at all', async () => {
    const claim = await reversalFixtures(createPgLedger(pool)).openedClaim();
    const scope = `raw-${randomUUID()}`;
    await inRawTransaction(pool, async (c) => {
      await insertScopeWithAccounts(c, scope);
      const txnId = randomUUID();
      await c.query(ledgerQueries.insertTransaction, [txnId, 'settle', claim.claimId]);
      await insertEntries(c, txnId, scope, 5, 5);
    });
    await expect(read([claim.claimId])).rejects.toThrow('has no payout id in its key');
  });

  it('gives up on a locked table within the lock timeout', async () => {
    const reader = createPgLedgerReader(pool, { lockTimeout: '100ms' });
    await inRawTransaction(pool, async (c) => {
      await c.query(attacks.lockLedgerTablesNowait);
      await expect(reader.claimFacts({ claimIds: [], bookedFrom: 0, bookedTo: 1 })).rejects.toThrow(
        'lock timeout',
      );
    });
  });

  it('throws on a settle key that names no payout, rather than skip the posting', async () => {
    const { claim } = await settled('unused', randomUUID());
    await expect(read([claim.claimId])).rejects.toThrow('has no payout id in its key');
  });
});

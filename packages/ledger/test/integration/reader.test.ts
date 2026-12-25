import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgLedger, createPgLedgerReader, createPgPool, migrate } from '../../src/index.js';
import { databaseUrl, databaseUrlFor } from '../support/db.js';
import { CLAIM, FUNDED, reversalFixtures, valueOf } from '../support/reversal-fixtures.js';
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

const periodFacts = (scope: string, claimIds: readonly string[]) =>
  createPgLedgerReader(pool).periodFacts({ scope, claimIds });
const fixtures = () => reversalFixtures(createPgLedger(pool));
const only = async (claim: { scope: string; claimId: string }) =>
  periodFacts(claim.scope, [claim.claimId]);
const fact = (claimId: string, state: string, hasReserve: boolean, reversed: boolean) => ({
  claimId,
  state,
  hasReserve,
  reversed,
});

describe('LedgerReader.periodFacts', () => {
  it('F1 reads an unfunded scope as no cap and leaves unknown claims out', async () => {
    expect(await periodFacts(`period-${randomUUID()}`, [randomUUID()])).toEqual({
      unused: 0n,
      claims: [],
    });
  });

  it('F1 reads an opened claim without a reserve', async () => {
    const claim = await fixtures().openedClaim();
    expect(await only(claim)).toEqual({
      unused: FUNDED,
      claims: [fact(claim.claimId, 'requested', false, false)],
    });
  });

  it('F1 reads a reserve posted before the status followed', async () => {
    const claim = await fixtures().openedClaim();
    valueOf(await createPgLedger(pool).reserveClaim(claim.posting()));
    expect(await only(claim)).toEqual({
      unused: FUNDED - CLAIM,
      claims: [fact(claim.claimId, 'requested', true, false)],
    });
  });

  it('F1 reads a reserved claim', async () => {
    const f = fixtures();
    const claim = await f.openedClaim();
    await f.reserve(claim);
    expect(await only(claim)).toEqual({
      unused: FUNDED - CLAIM,
      claims: [fact(claim.claimId, 'reserved', true, false)],
    });
  });

  it('F1 reads a failed claim with its cap back', async () => {
    const claim = await fixtures().failedClaim();
    expect(await only(claim)).toEqual({
      unused: FUNDED,
      claims: [fact(claim.claimId, 'failed', true, false)],
    });
  });

  it('F1 reads a settled claim', async () => {
    const claim = await fixtures().settledClaim();
    expect(await only(claim)).toEqual({
      unused: FUNDED - CLAIM,
      claims: [fact(claim.claimId, 'settled', true, false)],
    });
  });

  it('F1 marks a settled claim refunded later as reversed', async () => {
    const f = fixtures();
    const claim = await f.settledClaim();
    valueOf(await f.reverse(claim));
    const facts = await only(claim);
    expect(facts.claims).toEqual([fact(claim.claimId, 'settled', true, true)]);
    expect(facts.unused).toBe((await createPgLedger(pool).periodSummary(claim.scope)).unused);
  });

  it('F1 reads a reversed claim', async () => {
    const f = fixtures();
    const claim = await f.paidClaim();
    valueOf(await f.reverse(claim));
    expect((await only(claim)).claims).toEqual([fact(claim.claimId, 'reversed', true, true)]);
  });
});

describe('ScopedClaimsReader.claimsByScope', () => {
  it('reads every claim of a matching scope with its reserve and times, and no other', async () => {
    const ledger = createPgLedger(pool);
    const claims = reversalFixtures(ledger);
    const [held, released, untouched] = [
      await claims.openedClaim(),
      await claims.openedClaim(),
      await claims.openedClaim(),
    ];
    await claims.reserve(held);
    await claims.reserve(released);
    valueOf(await ledger.applyClaimEvent(released.claimId, { type: 'reserved' }));
    valueOf(await ledger.applyClaimEvent(released.claimId, { type: 'ended_on_chain' }));
    valueOf(await ledger.releaseClaim(released.posting(`release:${released.claimId}`)));
    const scopes = [held, released, untouched].map((claim) => claim.scope);

    const scoped = await createPgLedgerReader(pool).claimsByScope({
      scopePattern: `^(${[...new Set(scopes)].join('|')})$`,
    });

    const byId = new Map(scoped.map((claim) => [claim.record.claimId, claim]));
    expect(byId.get(held.claimId)).toMatchObject({
      reserve: CLAIM,
      reservedAt: expect.any(Number),
      returnedAt: null,
    });
    expect(byId.get(released.claimId)).toMatchObject({
      status: { state: 'failed', reason: 'ended_on_chain' },
      reserve: 0n,
      reservedAt: expect.any(Number),
      returnedAt: expect.any(Number),
      statusAt: expect.any(Number),
    });
    expect(byId.get(untouched.claimId)).toMatchObject({
      reserve: 0n,
      reservedAt: null,
      returnedAt: null,
      openedAt: expect.any(Number),
    });
    const none = await createPgLedgerReader(pool).claimsByScope({ scopePattern: '^nothing$' });
    expect(none).toEqual([]);
  });
});

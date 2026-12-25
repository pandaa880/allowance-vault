import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgLedger, createPgPool, migrate, PgLedgerRepository } from '../../src/index.js';
import { ledgerQueries, migrationQueries } from '../../src/infrastructure/pg/queries.js';
import { databaseUrl, databaseUrlFor } from '../support/db.js';
import {
  attackWithTablesLocked,
  countOf,
  inRawTransaction,
  insertAccount,
  insertScope,
  insertTxn,
} from '../support/raw.js';
import { reversalFixtures, valueOf } from '../support/reversal-fixtures.js';
import {
  admin,
  attacks,
  CHECK_VIOLATION,
  FOREIGN_KEY_VIOLATION,
  inspect,
  MIGRATION_LOCK,
  UNIQUE_VIOLATION,
} from '../support/sql.js';

/**
 * The shared test database is already migrated after the first run, so on a warm container
 * `migrate()` does nothing and its real path is never exercised. This runs it from nothing, in a
 * throwaway database, every time. (A schema would not do: the migration creates its own.)
 */
const dbName = `migrate_test_${randomUUID().replaceAll('-', '')}`;

let adminPool: Pool;
let fresh: Pool;

beforeAll(async () => {
  adminPool = createPgPool(databaseUrl);
  await adminPool.query(admin.createDatabase(dbName));
  fresh = createPgPool(databaseUrlFor(dbName));
});
afterAll(async () => {
  await fresh.end();
  await adminPool.query(admin.dropDatabase(dbName));
  await adminPool.end();
});

/** A real adjustment row: a settled claim whose payout came back. */
async function adjustmentRow() {
  const ledger = createPgLedger(fresh);
  const fixtures = reversalFixtures(ledger);
  const claim = await fixtures.settledClaim();
  valueOf(await fixtures.reverse(claim, { partnerPayoutId: randomUUID() }));
  const [row] = valueOf(await ledger.claimAdjustments(claim.claimId));
  if (!row) throw new Error('no adjustment row was written');
  return row;
}

describe('migrate() on an empty database', () => {
  it('M1 applies the five migrations in order, and a second run applies none', async () => {
    expect(await migrate(fresh)).toEqual([
      '0001_init.sql',
      '0002_claims.sql',
      '0003_reversals.sql',
      '0004_fx_terms.sql',
      '0005_ended_on_chain.sql',
    ]);
    expect(await migrate(fresh)).toEqual([]);
  });

  it('creates the ledger tables', async () => {
    const { rows } = await fresh.query<{ table_name: string }>(inspect.ledgerTables);
    expect(rows.map((r) => r.table_name)).toEqual([
      'accounts',
      'claim_confirmed_rates',
      'claim_fx_terms',
      'claim_quotes',
      'claim_transitions',
      'claims',
      'idempotency_keys',
      'journal_entries',
      'post_settlement_adjustments',
      'scopes',
      'transactions',
    ]);
  });

  it('records what it applied', async () => {
    const { rows } = await fresh.query<{ name: string }>(migrationQueries.listApplied);
    expect(rows.map((r) => r.name)).toEqual([
      '0001_init.sql',
      '0002_claims.sql',
      '0003_reversals.sql',
      '0004_fx_terms.sql',
      '0005_ended_on_chain.sql',
    ]);
  });

  it('leaves the migration lock released, so the next run does not hang', async () => {
    const { rows } = await fresh.query<{ free: boolean }>(inspect.tryMigrationLock, [
      ...MIGRATION_LOCK,
    ]);
    expect(rows[0]?.free).toBe(true);
    await fresh.query(inspect.unlockAll);
  });

  it('gives up instead of waiting forever when another migrator holds the lock', async () => {
    const holder = await fresh.connect();
    try {
      await holder.query(migrationQueries.lock, [...MIGRATION_LOCK]);
      await expect(migrate(fresh, { lockWaitTimeout: '200ms' })).rejects.toThrow(/lock timeout/i);
    } finally {
      await holder.query(migrationQueries.unlock, [...MIGRATION_LOCK]);
      holder.release();
    }
    // Once the other migrator is gone, a run goes through again.
    await expect(migrate(fresh)).resolves.toEqual([]);
  });

  it('removes the public right to create temporary tables', async () => {
    expect(await countOf(fresh, inspect.publicTempGrants, [])).toBe(0);
  });

  it('gives every trigger function a pinned search_path', async () => {
    const { rows } = await fresh.query<{ proname: string; proconfig: string[] | null }>(
      inspect.ledgerFunctions,
    );
    expect(rows.length).toBeGreaterThan(0);
    const unpinned = rows
      .filter((row) => !row.proconfig?.includes('search_path=pg_catalog, pg_temp'))
      .map((row) => row.proname);
    expect(unpinned).toEqual([]);
  });

  describe('post_settlement_adjustments', () => {
    const adjustmentAttacks = attacks.mutations.filter((statement) =>
      statement.includes('post_settlement_adjustments'),
    );

    it('the attack list covers UPDATE, DELETE and TRUNCATE on the table', () => {
      expect(adjustmentAttacks).toEqual([
        expect.stringMatching(/^UPDATE /),
        expect.stringMatching(/^DELETE /),
        expect.stringMatching(/^TRUNCATE /),
      ]);
    });

    it.each(adjustmentAttacks)(
      'M2 rejects %s, also with triggers switched off (replica mode)',
      async (statement) => {
        await adjustmentRow();
        const client = await fresh.connect();
        try {
          await expect(attackWithTablesLocked(client, statement)).rejects.toThrow(/append-only/i);
          await client.query(attacks.replicaModeOn);
          await expect(attackWithTablesLocked(client, statement)).rejects.toThrow(/append-only/i);
        } finally {
          await client.query(attacks.replicaModeOff);
          client.release();
        }
      },
    );

    it('M3 rejects a second row for the same (claim_id, partner_payout_id)', async () => {
      const row = await adjustmentRow();
      // A new id and a different refund id, so only the pair rule can be what refuses it first.
      await expect(
        fresh.query(ledgerQueries.insertPostSettlementAdjustment, [
          randomUUID(),
          row.claimId,
          row.partnerPayoutId,
          'other',
          randomUUID(),
        ]),
      ).rejects.toMatchObject({
        code: UNIQUE_VIOLATION,
        constraint: 'post_settlement_adjustments_claim_payout_uq',
      });
    });

    it('M4 rejects two rows that point at the same refund transaction', async () => {
      const row = await adjustmentRow();
      await expect(
        fresh.query(ledgerQueries.insertPostSettlementAdjustment, [
          randomUUID(),
          row.claimId,
          `${row.partnerPayoutId}-other`,
          'other',
          row.refundTxnId,
        ]),
      ).rejects.toMatchObject({
        code: UNIQUE_VIOLATION,
        constraint: 'post_settlement_adjustments_refund_uq',
      });
    });

    it('M7 the row has its own uuid id, and a reused id is refused by the primary key', async () => {
      const row = await adjustmentRow();
      expect(row.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

      // A paid claim's reversal leaves an unused refund of that claim: with a new pair and that
      // refund, every other rule passes, so only the reused id can be what refuses the row.
      const fixtures = reversalFixtures(createPgLedger(fresh));
      const other = await fixtures.paidClaim();
      const payoutId = randomUUID();
      valueOf(await fixtures.reverse(other, { partnerPayoutId: payoutId }));
      const refund = await new PgLedgerRepository(fresh).withTransaction((tx) =>
        tx.findIdempotencyKey(`refund:${other.claimId}:${payoutId}`),
      );
      await expect(
        fresh.query(ledgerQueries.insertPostSettlementAdjustment, [
          row.id,
          other.claimId,
          payoutId,
          'other',
          refund?.txnId,
        ]),
      ).rejects.toMatchObject({
        code: UNIQUE_VIOLATION,
        constraint: 'post_settlement_adjustments_pkey',
      });
    });

    it('M5 rejects a refund_txn_id that is not a refund of the same claim', async () => {
      const ledger = createPgLedger(fresh);
      const fixtures = reversalFixtures(ledger);
      const claim = await fixtures.openedClaim();
      const reserved = valueOf(await ledger.reserveClaim(claim.posting()));

      // A paid claim's reversal writes a refund and no adjustment row, so it backs nothing yet.
      const other = await fixtures.paidClaim();
      const payoutId = randomUUID();
      valueOf(await fixtures.reverse(other, { partnerPayoutId: payoutId }));
      const otherRefund = await new PgLedgerRepository(fresh).withTransaction((tx) =>
        tx.findIdempotencyKey(`refund:${other.claimId}:${payoutId}`),
      );
      expect(otherRefund).toBeDefined();

      for (const txnId of [reserved.txnId, otherRefund?.txnId]) {
        await expect(
          fresh.query(ledgerQueries.insertPostSettlementAdjustment, [
            randomUUID(),
            claim.claimId,
            randomUUID(),
            'other',
            txnId,
          ]),
        ).rejects.toMatchObject({
          code: FOREIGN_KEY_VIOLATION,
          constraint: 'post_settlement_adjustments_refund_fk',
        });
      }
    });
  });

  it('M6 refuses a credit on `fx_adjustment` by exact kind, not by a LIKE pattern', async () => {
    const scope = `period-${randomUUID()}`;
    await expect(
      inRawTransaction(fresh, async (client) => {
        await insertScope(client, scope);
        await insertAccount(client, {
          id: `${scope}/fx_adjustment`,
          scope,
          kind: 'fx_adjustment',
        });
        await insertAccount(client, { id: `${scope}/source`, scope, kind: 'source' });
        await client.query(ledgerQueries.insertEntries, [
          await insertTxn(client),
          [`${scope}/fx_adjustment`, `${scope}/source`],
          ['credit', 'debit'],
          ['5', '5'],
        ]);
      }),
    ).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: 'journal_entries_fx_adjustment_debit_only_ck',
    });

    for (const name of [
      'journal_entries_fx_adjustment_debit_only_ck',
      'journal_entries_refunded_debit_only_ck',
    ]) {
      const { rows } = await fresh.query<{ def: string }>(inspect.constraintDef, [name]);
      expect(rows[0]?.def).toContain('split_part');
      // Postgres prints LIKE as `~~`.
      expect(rows[0]?.def).not.toMatch(/LIKE|~~/i);
    }
  });
});

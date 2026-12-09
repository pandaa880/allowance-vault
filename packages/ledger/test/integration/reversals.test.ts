import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLedger } from '../../src/application/ledger.js';
import type {
  LedgerRepository,
  LedgerTx,
  NewPostSettlementAdjustment,
  NewTransaction,
} from '../../src/application/ports.js';
import type { ClaimRecord, ClaimTransitionRow } from '../../src/domain/claims.js';
import { InvalidRequest } from '../../src/domain/errors.js';
import { err, ok } from '../../src/domain/result.js';
import { createPgLedger, createPgPool, migrate, PgLedgerRepository } from '../../src/index.js';
import { ledgerQueries } from '../../src/infrastructure/pg/queries.js';
import { databaseUrl } from '../support/db.js';
import {
  countOf,
  inRawTransaction,
  insertAccount,
  insertScope,
  insertTxn,
} from '../support/raw.js';
import {
  CLAIM,
  FUNDED,
  reversalFixtures,
  valueOf,
  type ClaimFixture,
} from '../support/reversal-fixtures.js';
import { CHECK_VIOLATION, inspect } from '../support/sql.js';

let pool: Pool;
let ledger: ReturnType<typeof createPgLedger>;
let fx: ReturnType<typeof reversalFixtures>;

beforeAll(async () => {
  pool = createPgPool(databaseUrl);
  await migrate(pool);
  ledger = createPgLedger(pool);
  fx = reversalFixtures(ledger);
});
afterAll(async () => {
  await pool.end();
});

const keyCount = (key: string) => countOf(pool, inspect.keyRows, [key]);
const txnCount = (claim: ClaimFixture, kind: string) =>
  countOf(pool, inspect.claimTxnRows, [claim.claimId, kind]);
const transitionCount = (claim: ClaimFixture) =>
  countOf(pool, inspect.claimTransitionRows, [claim.claimId]);
const statusOf = async (claim: ClaimFixture) =>
  valueOf(await ledger.claimStatus(claim.claimId)).status.state;
const adjustmentsOf = async (claim: ClaimFixture) =>
  valueOf(await ledger.claimAdjustments(claim.claimId));
const refundKey = (claim: ClaimFixture, payoutId: string) => `refund:${claim.claimId}:${payoutId}`;
const restoreKey = (claim: ClaimFixture, payoutId: string) =>
  `restore:${claim.claimId}:${payoutId}`;

/** The transaction id stored under an idempotency key. */
async function txnIdOfKey(key: string): Promise<string | undefined> {
  const row = await new PgLedgerRepository(pool).withTransaction((tx) =>
    tx.findIdempotencyKey(key),
  );
  return row?.txnId;
}

/** A transaction that behaves like `inner`, but throws when the restore posting is inserted. */
class FailingRestoreTx implements LedgerTx {
  constructor(private readonly inner: LedgerTx) {}
  lockScopes = (scopes: readonly string[]) => this.inner.lockScopes(scopes);
  claimIdempotencyKey = (key: string, hash: string, txnId: string) =>
    this.inner.claimIdempotencyKey(key, hash, txnId);
  findIdempotencyKey = (key: string) => this.inner.findIdempotencyKey(key);
  async insertTransaction(txn: NewTransaction): Promise<void> {
    if (txn.kind === 'restore') throw new Error('injected restore failure');
    await this.inner.insertTransaction(txn);
  }
  scopeTotals = (scope: string) => this.inner.scopeTotals(scope);
  lockClaim = (claimId: string) => this.inner.lockClaim(claimId);
  insertClaim = (claim: ClaimRecord) => this.inner.insertClaim(claim);
  findClaim = (claimId: string) => this.inner.findClaim(claimId);
  latestClaimTransition = (claimId: string) => this.inner.latestClaimTransition(claimId);
  insertClaimTransition = (row: ClaimTransitionRow) => this.inner.insertClaimTransition(row);
  claimReservedTotals = (claimId: string) => this.inner.claimReservedTotals(claimId);
  claimReleasedTotals = (claimId: string) => this.inner.claimReleasedTotals(claimId);
  insertPostSettlementAdjustment = (row: NewPostSettlementAdjustment) =>
    this.inner.insertPostSettlementAdjustment(row);
  findPostSettlementAdjustment = (claimId: string, partnerPayoutId: string) =>
    this.inner.findPostSettlementAdjustment(claimId, partnerPayoutId);
  listPostSettlementAdjustments = (claimId: string) =>
    this.inner.listPostSettlementAdjustments(claimId);
}

const failingRestoreRepo = (inner: LedgerRepository): LedgerRepository => ({
  withTransaction: (work) => inner.withTransaction((tx) => work(new FailingRestoreTx(tx))),
});

/** A generic two-entry posting with no claim, for the guard tests. */
const post = (
  scope: string,
  kind: string,
  debit: 'source' | 'released' | 'reserved' | 'fx_adjustment',
  credit: 'restored' | 'released' | 'refunded' | 'source',
  amount: bigint,
) =>
  ledger.postTransaction({
    idempotencyKey: randomUUID(),
    kind,
    claimId: null,
    currency: 'USDC',
    entries: [
      { account: { scope, kind: debit }, direction: 'debit', amount },
      { account: { scope, kind: credit }, direction: 'credit', amount },
    ],
  });

describe('reverseClaim', () => {
  it('R1 reverses a paid claim in its own period: reversed, refunded, restored', async () => {
    const claim = await fx.paidClaim();
    const payoutId = randomUUID();
    expect(await fx.reverse(claim, { partnerPayoutId: payoutId })).toEqual(
      ok({ status: 'created', recordedAs: 'reversed', restored: true }),
    );
    expect(await statusOf(claim)).toBe('reversed');
    expect(await ledger.periodSummary(claim.scope)).toMatchObject({
      released: 0n,
      refunded: CLAIM,
      restored: CLAIM,
      unused: FUNDED, // the value before the reserve
    });
  });

  it('R2 records a settled claim as a post-settlement adjustment and leaves it settled', async () => {
    const claim = await fx.settledClaim();
    const payoutId = randomUUID();
    expect(
      await fx.reverse(claim, { partnerPayoutId: payoutId, adjustmentReason: 'partner_recall' }),
    ).toEqual(ok({ status: 'created', recordedAs: 'post_settlement_adjustment', restored: true }));
    expect(await statusOf(claim)).toBe('settled');

    const refundTxnId = await txnIdOfKey(refundKey(claim, payoutId));
    expect(refundTxnId).toBeDefined();
    const adjustments = await adjustmentsOf(claim);
    expect(adjustments).toHaveLength(1);
    expect(adjustments[0]).toMatchObject({
      claimId: claim.claimId,
      partnerPayoutId: payoutId,
      reason: 'partner_recall',
      refundTxnId,
    });
    // The same postings as R1.
    expect(await ledger.periodSummary(claim.scope)).toMatchObject({
      released: 0n,
      refunded: CLAIM,
      restored: CLAIM,
      unused: FUNDED,
    });
  });

  it('R3 refunds but gives no cap back when the claim period is closed', async () => {
    const claim = await fx.paidClaim();
    const later = await fx.fundedScope(500_000n);
    const laterBefore = await ledger.periodSummary(later);
    const claimScopeBefore = (await ledger.periodSummary(claim.scope)).unused;

    expect(await fx.reverse(claim, { currentScope: later })).toEqual(
      ok({ status: 'created', recordedAs: 'reversed', restored: false }),
    );
    expect(await ledger.periodSummary(claim.scope)).toMatchObject({
      refunded: CLAIM,
      restored: 0n,
      unused: claimScopeBefore, // no cap back
    });
    expect(await countOf(pool, inspect.restoredEntriesInScope, [claim.scope])).toBe(0);
    expect(await countOf(pool, inspect.restoredEntriesInScope, [later])).toBe(0);
    expect(await txnCount(claim, 'restore')).toBe(0);
    expect(await ledger.periodSummary(later)).toEqual(laterBefore);
  });

  it('R4 replays a duplicate call: same result, one refund and one restore', async () => {
    const claim = await fx.paidClaim();
    const payoutId = randomUUID();
    const first = await fx.reverse(claim, { partnerPayoutId: payoutId });
    const second = await fx.reverse(claim, { partnerPayoutId: payoutId });
    expect(first).toEqual(ok({ status: 'created', recordedAs: 'reversed', restored: true }));
    expect(second).toEqual(ok({ status: 'replayed', recordedAs: 'reversed', restored: true }));
    expect(await txnCount(claim, 'refund')).toBe(1);
    expect(await txnCount(claim, 'restore')).toBe(1);
  });

  it('R5 a second trigger in another period replays the first call, whichever came first', async () => {
    // Webhook in the claim period, then the statement line after the period closed.
    const first = await fx.paidClaim();
    const payoutId = randomUUID();
    expect(await fx.reverse(first, { partnerPayoutId: payoutId })).toEqual(
      ok({ status: 'created', recordedAs: 'reversed', restored: true }),
    );
    const afterFirst = await ledger.periodSummary(first.scope);
    expect(
      await fx.reverse(first, { partnerPayoutId: payoutId, currentScope: 'period-later' }),
    ).toEqual(ok({ status: 'replayed', recordedAs: 'reversed', restored: true }));
    expect(await ledger.periodSummary(first.scope)).toEqual(afterFirst);
    expect(await txnCount(first, 'refund')).toBe(1);
    expect(await txnCount(first, 'restore')).toBe(1);

    // The reverse order on a new claim: the period had closed when the first trigger landed.
    const second = await fx.paidClaim();
    const secondPayoutId = randomUUID();
    expect(
      await fx.reverse(second, { partnerPayoutId: secondPayoutId, currentScope: 'period-later' }),
    ).toEqual(ok({ status: 'created', recordedAs: 'reversed', restored: false }));
    const afterSecond = await ledger.periodSummary(second.scope);
    expect(await fx.reverse(second, { partnerPayoutId: secondPayoutId })).toEqual(
      ok({ status: 'replayed', recordedAs: 'reversed', restored: false }),
    );
    expect(await ledger.periodSummary(second.scope)).toEqual(afterSecond);
    expect(await txnCount(second, 'refund')).toBe(1);
    expect(await txnCount(second, 'restore')).toBe(0); // no cap back after the fact
    expect(await countOf(pool, inspect.restoredEntriesInScope, [second.scope])).toBe(0);
  });

  it.each([
    [
      'reserved',
      async () => {
        const claim = await fx.openedClaim();
        await fx.reserve(claim);
        return claim;
      },
    ],
    [
      'payout_unknown',
      async () => {
        const claim = await fx.openedClaim();
        await fx.reserve(claim);
        valueOf(await ledger.applyClaimEvent(claim.claimId, { type: 'submit_unknown' }));
        return claim;
      },
    ],
  ] as const)(
    'R6 refuses a reversal before paid (%s), writes nothing, then works once paid',
    async (state, setup) => {
      const claim = await setup();
      const payoutId = randomUUID();
      const transitionsBefore = await transitionCount(claim);
      const summaryBefore = await ledger.periodSummary(claim.scope);

      expect(await fx.reverse(claim, { partnerPayoutId: payoutId })).toEqual(
        err({ kind: 'IllegalTransition', from: state, event: 'partner_reversed' }),
      );
      expect(await transitionCount(claim)).toBe(transitionsBefore);
      expect(await txnCount(claim, 'refund')).toBe(0);
      expect(await txnCount(claim, 'restore')).toBe(0);
      expect(await keyCount(refundKey(claim, payoutId))).toBe(0);
      expect(await ledger.periodSummary(claim.scope)).toEqual(summaryBefore);

      await fx.pay(claim);
      expect(await fx.reverse(claim, { partnerPayoutId: payoutId })).toEqual(
        ok({ status: 'created', recordedAs: 'reversed', restored: true }),
      );
    },
  );

  it('R7 refuses a reversal of a claim that failed at the partner, writes nothing', async () => {
    const claim = await fx.failedClaim();
    const payoutId = randomUUID();
    const transitionsBefore = await transitionCount(claim);
    const summaryBefore = await ledger.periodSummary(claim.scope);
    expect(await fx.reverse(claim, { partnerPayoutId: payoutId })).toEqual(
      err({ kind: 'IllegalTransition', from: 'failed', event: 'partner_reversed' }),
    );
    expect(await transitionCount(claim)).toBe(transitionsBefore);
    expect(await txnCount(claim, 'refund')).toBe(0);
    expect(await keyCount(refundKey(claim, payoutId))).toBe(0);
    expect(await ledger.periodSummary(claim.scope)).toEqual(summaryBefore);
  });

  it('R8 refuses a second reversal of a reversed claim under another payout id', async () => {
    const claim = await fx.paidClaim();
    valueOf(await fx.reverse(claim));
    const summaryBefore = await ledger.periodSummary(claim.scope);
    const transitionsBefore = await transitionCount(claim);
    const otherPayout = randomUUID();

    expect(await fx.reverse(claim, { partnerPayoutId: otherPayout })).toEqual(
      err({ kind: 'ClaimNotReleased', claimId: claim.claimId, releasedAfter: -CLAIM }),
    );
    // The whole unit of work rolled back: no adjustment row, no refund, no restore.
    expect(await adjustmentsOf(claim)).toEqual([]);
    expect(await keyCount(refundKey(claim, otherPayout))).toBe(0);
    expect(await keyCount(restoreKey(claim, otherPayout))).toBe(0);
    expect(await txnCount(claim, 'refund')).toBe(1);
    expect(await txnCount(claim, 'restore')).toBe(1);
    expect(await transitionCount(claim)).toBe(transitionsBefore);
    expect(await ledger.periodSummary(claim.scope)).toEqual(summaryBefore);
  });

  it('R9 refuses a second reversal of a settled claim under another payout id', async () => {
    const claim = await fx.settledClaim();
    expect(await fx.reverse(claim)).toMatchObject({
      ok: true,
      value: { status: 'created', recordedAs: 'post_settlement_adjustment' },
    });
    expect(await fx.reverse(claim, { partnerPayoutId: randomUUID() })).toEqual(
      err({ kind: 'ClaimNotReleased', claimId: claim.claimId, releasedAfter: -CLAIM }),
    );
    expect(await adjustmentsOf(claim)).toHaveLength(1);
    expect(await txnCount(claim, 'refund')).toBe(1);
  });

  it.each([
    ['paid', () => fx.paidClaim(), 'reversed'],
    ['settled', () => fx.settledClaim(), 'post_settlement_adjustment'],
  ] as const)(
    'R10 is atomic: a failure after the refund insert leaves nothing behind (%s claim)',
    async (state, setup, recordedAs) => {
      // Built here: the pool only exists once `beforeAll` has run.
      const failing = createLedger({
        repo: failingRestoreRepo(new PgLedgerRepository(pool)),
        newId: randomUUID,
      });
      const claim = await setup();
      const payoutId = randomUUID();
      const transitionsBefore = await transitionCount(claim);
      const summaryBefore = await ledger.periodSummary(claim.scope);
      const request = {
        claimId: claim.claimId,
        partnerPayoutId: payoutId,
        currentScope: claim.scope,
        adjustmentReason: 'other',
      } as const;

      await expect(failing.reverseClaim(request)).rejects.toThrow('injected restore failure');

      expect(await statusOf(claim)).toBe(state);
      expect(await transitionCount(claim)).toBe(transitionsBefore);
      expect(await adjustmentsOf(claim)).toEqual([]);
      expect(await txnCount(claim, 'refund')).toBe(0);
      expect(await keyCount(refundKey(claim, payoutId))).toBe(0);
      expect(await ledger.periodSummary(claim.scope)).toEqual(summaryBefore);

      expect(await ledger.reverseClaim(request)).toEqual(
        ok({ status: 'created', recordedAs, restored: true }),
      );
    },
  );

  it('R11 two parallel calls for one claim and payout: one created, one replayed', async () => {
    const claim = await fx.paidClaim();
    const payoutId = randomUUID();
    const outcomes = await Promise.all([
      fx.reverse(claim, { partnerPayoutId: payoutId }),
      fx.reverse(claim, { partnerPayoutId: payoutId }),
    ]);
    expect(outcomes.map((o) => valueOf(o).status).toSorted()).toEqual(['created', 'replayed']);
    expect(await txnCount(claim, 'refund')).toBe(1);
    expect(await txnCount(claim, 'restore')).toBe(1);
    expect(await ledger.periodSummary(claim.scope)).toMatchObject({
      refunded: CLAIM,
      restored: CLAIM,
    });
  });

  it('R12 refuses an unknown claim, and throws InvalidRequest for a bad payout id before a connection', async () => {
    const claimId = randomUUID();
    expect(
      await ledger.reverseClaim({
        claimId,
        partnerPayoutId: randomUUID(),
        currentScope: 'period-now',
        adjustmentReason: 'other',
      }),
    ).toEqual(err({ kind: 'UnknownClaim', claimId }));

    const repo = { withTransaction: vi.fn<() => Promise<never>>() };
    const untouched = createLedger({ repo, newId: randomUUID });
    for (const partnerPayoutId of ['', 'x'.repeat(101), 'a/b']) {
      await expect(
        untouched.reverseClaim({
          claimId,
          partnerPayoutId,
          currentScope: 'period-now',
          adjustmentReason: 'other',
        }),
      ).rejects.toBeInstanceOf(InvalidRequest);
    }
    expect(repo.withTransaction).not.toHaveBeenCalled();
  });

  it('R13 a restore never lifts `unused` above `authorized`', async () => {
    const claim = await fx.paidClaim();
    valueOf(await fx.reverse(claim));
    const summary = await ledger.periodSummary(claim.scope);
    expect(summary.unused).toBeLessThanOrEqual(summary.authorized);
    expect(summary.unused).toBe(summary.authorized);
  });
});

describe('guards on generic postings', () => {
  it('G1 refuses a credit to `refunded`, in the ledger and in the database', async () => {
    const scope = `period-${randomUUID()}`;
    await expect(post(scope, 'refund', 'source', 'refunded', 5n)).rejects.toBeInstanceOf(
      InvalidRequest,
    );

    await expect(
      inRawTransaction(pool, async (client) => {
        await insertScope(client, scope);
        await insertAccount(client, { id: `${scope}/refunded`, scope, kind: 'refunded' });
        await insertAccount(client, { id: `${scope}/source`, scope, kind: 'source' });
        const txnId = await insertTxn(client);
        await client.query(ledgerQueries.insertEntries, [
          txnId,
          [`${scope}/refunded`, `${scope}/source`],
          ['credit', 'debit'],
          ['5', '5'],
        ]);
      }),
    ).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: 'journal_entries_refunded_debit_only_ck',
    });
  });

  it('G2 refuses to restore more than the scope refunded, and allows exactly that much', async () => {
    const claim = await fx.paidClaim();
    valueOf(await fx.reverse(claim, { currentScope: 'period-later' })); // refunded, not restored
    const before = await ledger.periodSummary(claim.scope);
    expect(before).toMatchObject({ refunded: CLAIM, restored: 0n });

    const over = await post(claim.scope, 'restore', 'source', 'restored', CLAIM + 1n);
    expect(over).toEqual(
      err({ kind: 'OverRestored', scope: claim.scope, restored: CLAIM + 1n, refunded: CLAIM }),
    );
    expect(await ledger.periodSummary(claim.scope)).toEqual(before);

    expect(await post(claim.scope, 'restore', 'source', 'restored', CLAIM)).toMatchObject({
      ok: true,
    });
    expect(await ledger.periodSummary(claim.scope)).toMatchObject({ restored: CLAIM });
  });

  it('G3 refuses a second refund for one claim (released → refunded twice)', async () => {
    const claim = await fx.paidClaim();
    // The refund posting: credit released, debit refunded.
    const refund = (key: string) =>
      ledger.postTransaction({
        idempotencyKey: key,
        kind: 'refund',
        claimId: claim.claimId,
        currency: 'USDC',
        entries: [
          { account: { scope: claim.scope, kind: 'released' }, direction: 'credit', amount: CLAIM },
          { account: { scope: claim.scope, kind: 'refunded' }, direction: 'debit', amount: CLAIM },
        ],
      });
    expect(await refund(randomUUID())).toMatchObject({ ok: true });
    expect(await refund(randomUUID())).toEqual(
      err({ kind: 'ClaimNotReleased', claimId: claim.claimId, releasedAfter: -CLAIM }),
    );
  });

  it('G4 refuses a refund for a claim that was reserved but never settled', async () => {
    const claim = await fx.openedClaim();
    await fx.reserve(claim);
    const outcome = await ledger.postTransaction({
      idempotencyKey: randomUUID(),
      kind: 'refund',
      claimId: claim.claimId,
      currency: 'USDC',
      entries: [
        { account: { scope: claim.scope, kind: 'released' }, direction: 'credit', amount: CLAIM },
        { account: { scope: claim.scope, kind: 'refunded' }, direction: 'debit', amount: CLAIM },
      ],
    });
    expect(outcome).toEqual(
      err({ kind: 'ClaimNotReleased', claimId: claim.claimId, releasedAfter: -CLAIM }),
    );
  });

  it('G5 a generic fx_adjustment posting that drives `unused` below zero is refused', async () => {
    const scope = await fx.fundedScope(1_000n);
    const outcome = await ledger.postTransaction({
      idempotencyKey: randomUUID(),
      kind: 'fx_adjustment',
      claimId: null,
      currency: 'USDC',
      entries: [
        { account: { scope, kind: 'fx_adjustment' }, direction: 'debit', amount: 1_001n },
        { account: { scope, kind: 'source' }, direction: 'credit', amount: 1_001n },
      ],
    });
    expect(outcome).toEqual(err({ kind: 'OverCommitted', scope, unusedAfter: -1n }));
    expect(await countOf(pool, inspect.fxEntriesInScope, [scope])).toBe(0);
  });
});

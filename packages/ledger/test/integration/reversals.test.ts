import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLedger } from '../../src/application/ledger.js';
import type { LedgerTx, NewTransaction } from '../../src/application/ports.js';
import { InvalidRequest } from '../../src/domain/errors.js';
import type { AccountKind } from '../../src/domain/journal.js';
import { err, ok } from '../../src/domain/result.js';
import { createPgLedger, createPgPool, migrate, PgLedgerRepository } from '../../src/index.js';
import { ledgerQueries } from '../../src/infrastructure/pg/queries.js';
import { databaseUrl } from '../support/db.js';
import { DelegatingTx, wrapRepository } from '../support/delegating-tx.js';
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

/** A reserved claim whose FX quote is on hold. */
const heldClaim = async (): Promise<ClaimFixture> => {
  const claim = await fx.openedClaim();
  await fx.reserve(claim);
  valueOf(await ledger.applyClaimEvent(claim.claimId, { type: 'fx_hold' }));
  return claim;
};

/** A held claim that ended `failed`, with its reserve released. */
const failedAfterHold = async (type: 'fx_declined' | 'fx_hold_expired') => {
  const claim = await heldClaim();
  valueOf(await ledger.applyClaimEvent(claim.claimId, { type }));
  valueOf(await ledger.releaseClaim(claim.posting()));
  return claim;
};

/** Throws when the restore posting is inserted. */
class FailingRestoreTx extends DelegatingTx {
  override async insertTransaction(txn: NewTransaction): Promise<void> {
    if (txn.kind === 'restore') throw new Error('injected restore failure');
    await super.insertTransaction(txn);
  }
}

/** Reports no `refunded` in a scope, so the restore that follows a refund looks unbacked. */
class HiddenRefundTx extends DelegatingTx {
  override async scopeTotals(scope: string): ReturnType<LedgerTx['scopeTotals']> {
    const totals = await super.scopeTotals(scope);
    delete totals.refunded;
    return totals;
  }
}

const ledgerWith = (wrap: (tx: LedgerTx) => LedgerTx) =>
  createLedger({ repo: wrapRepository(new PgLedgerRepository(pool), wrap), newId: randomUUID });

/** A caller's two-entry posting, for the guard tests. */
const post = (
  scope: string,
  kind: string,
  debit: AccountKind,
  credit: AccountKind,
  amount: bigint,
  claimId: string | null = null,
) =>
  ledger.postTransaction({
    idempotencyKey: randomUUID(),
    kind,
    claimId,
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
      const failing = ledgerWith((tx) => new FailingRestoreTx(tx));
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

  it('R15 a retry naming another adjustment reason is IdempotencyConflict; the same one replays', async () => {
    const claim = await fx.settledClaim();
    const payoutId = randomUUID();
    valueOf(await fx.reverse(claim, { partnerPayoutId: payoutId }));
    const summaryBefore = await ledger.periodSummary(claim.scope);

    expect(
      await fx.reverse(claim, { partnerPayoutId: payoutId, adjustmentReason: 'partner_recall' }),
    ).toEqual(err({ kind: 'IdempotencyConflict', idempotencyKey: refundKey(claim, payoutId) }));
    const adjustments = await adjustmentsOf(claim);
    expect(adjustments.map((a) => a.reason)).toEqual(['bank_return']);
    expect(await ledger.periodSummary(claim.scope)).toEqual(summaryBefore);

    expect(
      await fx.reverse(claim, {
        partnerPayoutId: payoutId,
        adjustmentReason: 'bank_return',
        currentScope: 'period-later',
      }),
    ).toEqual(ok({ status: 'replayed', recordedAs: 'post_settlement_adjustment', restored: true }));
  });

  it.each([
    ['requested', 'requested', () => fx.openedClaim()],
    ['fx_hold', 'fx_hold', heldClaim],
    ['failed(fx_declined)', 'failed', () => failedAfterHold('fx_declined')],
    ['failed(fx_hold_expired)', 'failed', () => failedAfterHold('fx_hold_expired')],
  ] as const)('R16 refuses a reversal from %s and writes nothing', async (_name, state, setup) => {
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
    expect(await adjustmentsOf(claim)).toEqual([]);
    expect(await ledger.periodSummary(claim.scope)).toEqual(summaryBefore);
  });

  it('R17 races end consistent: one refund per claim, never a refund without a record', async () => {
    const twice = await fx.paidClaim();
    const outcomes = await Promise.all([fx.reverse(twice), fx.reverse(twice)]);
    expect(outcomes.filter((o) => o.ok).map((o) => valueOf(o).status)).toEqual(['created']);
    expect(outcomes.filter((o) => !o.ok)).toEqual([
      err({ kind: 'ClaimNotReleased', claimId: twice.claimId, releasedAfter: -CLAIM }),
    ]);
    expect(await txnCount(twice, 'refund')).toBe(1);

    // Against the statement line: whichever takes the claim lock first decides the record.
    for (let round = 0; round < 10; round += 1) {
      const claim = await fx.paidClaim();
      const [reversal, reconciled] = await Promise.all([
        fx.reverse(claim),
        ledger.applyClaimEvent(claim.claimId, { type: 'reconciled' }),
      ]);
      const state = await statusOf(claim);
      expect(['reversed', 'settled']).toContain(state);
      expect(await txnCount(claim, 'refund')).toBe(1);
      expect(await adjustmentsOf(claim)).toHaveLength(state === 'settled' ? 1 : 0);
      expect(valueOf(reversal).recordedAs).toBe(
        state === 'settled' ? 'post_settlement_adjustment' : 'reversed',
      );
      expect(reconciled.ok).toBe(state === 'settled');
    }
  });
});

describe('applyClaimEvent and partner_reversed', () => {
  it('R14 refuses partner_reversed as a plain event, and reverseClaim still works', async () => {
    const claim = await fx.paidClaim();
    await expect(
      ledger.applyClaimEvent(claim.claimId, { type: 'partner_reversed' }),
    ).rejects.toBeInstanceOf(InvalidRequest);
    expect(await statusOf(claim)).toBe('paid');
    expect(await txnCount(claim, 'refund')).toBe(0);
    expect(await fx.reverse(claim)).toEqual(
      ok({ status: 'created', recordedAs: 'reversed', restored: true }),
    );
    expect(await statusOf(claim)).toBe('reversed');
    expect(await ledger.periodSummary(claim.scope)).toMatchObject({
      refunded: CLAIM,
      restored: CLAIM,
    });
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

  // OverRestored is reached through a repository wrapper: no caller posting can touch `restored`.
  it('G2 refuses any caller entry on `restored`; an unbacked restore is OverRestored', async () => {
    const claim = await fx.paidClaim();
    const before = await ledger.periodSummary(claim.scope);
    for (const claimId of [null, claim.claimId]) {
      await expect(
        post(claim.scope, 'restore', 'source', 'restored', CLAIM, claimId),
      ).rejects.toBeInstanceOf(InvalidRequest);
      await expect(
        post(claim.scope, 'restore', 'restored', 'source', CLAIM, claimId),
      ).rejects.toBeInstanceOf(InvalidRequest);
    }

    const payoutId = randomUUID();
    const unbacked = ledgerWith((tx) => new HiddenRefundTx(tx));
    expect(
      await unbacked.reverseClaim({
        claimId: claim.claimId,
        partnerPayoutId: payoutId,
        currentScope: claim.scope,
        adjustmentReason: 'other',
      }),
    ).toEqual(err({ kind: 'OverRestored', scope: claim.scope, restored: CLAIM, refunded: 0n }));
    expect(await keyCount(refundKey(claim, payoutId))).toBe(0);
    expect(await statusOf(claim)).toBe('paid');
    expect(await ledger.periodSummary(claim.scope)).toEqual(before);
  });

  it('G3 refuses the refund shape on a claim posting: only reverseClaim refunds', async () => {
    const claim = await fx.paidClaim();
    const before = await ledger.periodSummary(claim.scope);
    await expect(
      ledger.postTransaction({
        idempotencyKey: randomUUID(),
        kind: 'refund',
        claimId: claim.claimId,
        currency: 'USDC',
        entries: [
          { account: { scope: claim.scope, kind: 'released' }, direction: 'credit', amount: CLAIM },
          { account: { scope: claim.scope, kind: 'refunded' }, direction: 'debit', amount: CLAIM },
        ],
      }),
    ).rejects.toBeInstanceOf(InvalidRequest);
    expect(await txnCount(claim, 'refund')).toBe(0);
    expect(await ledger.periodSummary(claim.scope)).toEqual(before);
  });

  it('G4 refuses a fabricated release and any other claim shape, then reverseClaim still refuses', async () => {
    const claim = await fx.openedClaim();
    await fx.reserve(claim);
    const before = await ledger.periodSummary(claim.scope);
    const entry = (kind: AccountKind, direction: 'debit' | 'credit', amount = CLAIM) => ({
      account: { scope: claim.scope, kind },
      direction,
      amount,
    });
    const claimPosting = (kind: string, entries: ReturnType<typeof entry>[]) =>
      ledger.postTransaction({
        idempotencyKey: randomUUID(),
        kind,
        claimId: claim.claimId,
        currency: 'USDC',
        entries,
      });

    // A release debited from `source`: a payout that never happened.
    await expect(
      claimPosting('release', [entry('released', 'debit'), entry('source', 'credit')]),
    ).rejects.toBeInstanceOf(InvalidRequest);
    // Three entries.
    await expect(
      claimPosting('settle', [
        entry('released', 'debit', 100n),
        entry('released', 'debit', CLAIM - 100n),
        entry('reserved', 'credit'),
      ]),
    ).rejects.toBeInstanceOf(InvalidRequest);
    // The restore and fx shapes with a claim id.
    await expect(
      claimPosting('restore', [entry('source', 'debit'), entry('restored', 'credit')]),
    ).rejects.toBeInstanceOf(InvalidRequest);
    await expect(
      claimPosting('fx_adjustment', [entry('fx_adjustment', 'debit'), entry('source', 'credit')]),
    ).rejects.toBeInstanceOf(InvalidRequest);

    expect(await ledger.periodSummary(claim.scope)).toEqual(before);
    expect(await fx.reverse(claim)).toEqual(
      err({ kind: 'IllegalTransition', from: 'reserved', event: 'partner_reversed' }),
    );
  });

  it.each(['refund', 'restore', 'fx'])(
    'G6 refuses a caller key starting with %s: so a caller cannot pre-claim a reversal key',
    async (prefix) => {
      const claim = await fx.paidClaim();
      const payoutId = randomUUID();
      const key = `${prefix}:${claim.claimId}:${payoutId}`;
      await expect(
        ledger.postTransaction({
          idempotencyKey: key,
          kind: 'generic',
          claimId: null,
          currency: 'USDC',
          entries: [
            { account: { scope: claim.scope, kind: 'reserved' }, direction: 'debit', amount: 1n },
            { account: { scope: claim.scope, kind: 'source' }, direction: 'credit', amount: 1n },
          ],
        }),
      ).rejects.toBeInstanceOf(InvalidRequest);
      expect(await keyCount(key)).toBe(0);
      expect(await fx.reverse(claim, { partnerPayoutId: payoutId })).toEqual(
        ok({ status: 'created', recordedAs: 'reversed', restored: true }),
      );
    },
  );

  it('G7 refuses a credit to `fx_adjustment`, in the ledger and in the database', async () => {
    const scope = `period-${randomUUID()}`;
    await expect(
      post(scope, 'fx_adjustment', 'source', 'fx_adjustment', 5n),
    ).rejects.toBeInstanceOf(InvalidRequest);

    await expect(
      inRawTransaction(pool, async (client) => {
        await insertScope(client, scope);
        await insertAccount(client, {
          id: `${scope}/fx_adjustment`,
          scope,
          kind: 'fx_adjustment',
        });
        await insertAccount(client, { id: `${scope}/source`, scope, kind: 'source' });
        const txnId = await insertTxn(client);
        await client.query(ledgerQueries.insertEntries, [
          txnId,
          [`${scope}/fx_adjustment`, `${scope}/source`],
          ['credit', 'debit'],
          ['5', '5'],
        ]);
      }),
    ).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: 'journal_entries_fx_adjustment_debit_only_ck',
    });
  });

  it('G5 refuses any caller entry on `fx_adjustment`, so the exemption is unreachable', async () => {
    const claim = await fx.paidClaim();
    const before = await ledger.periodSummary(claim.scope);
    for (const claimId of [null, claim.claimId]) {
      await expect(
        post(claim.scope, 'fx_adjustment', 'fx_adjustment', 'source', FUNDED, claimId),
      ).rejects.toBeInstanceOf(InvalidRequest);
      await expect(
        post(claim.scope, 'fx_adjustment', 'source', 'fx_adjustment', 5n, claimId),
      ).rejects.toBeInstanceOf(InvalidRequest);
    }
    expect(await countOf(pool, inspect.fxEntriesInScope, [claim.scope])).toBe(0);
    expect(await ledger.periodSummary(claim.scope)).toEqual(before);
  });

  it('G8 refuses a no-claim un-refund and a no-claim restore', async () => {
    const claim = await fx.paidClaim();
    valueOf(await fx.reverse(claim, { currentScope: 'period-later' }));
    const before = await ledger.periodSummary(claim.scope);
    await expect(
      post(claim.scope, 'generic', 'refunded', 'released', CLAIM),
    ).rejects.toBeInstanceOf(InvalidRequest);
    await expect(post(claim.scope, 'generic', 'source', 'restored', CLAIM)).rejects.toBeInstanceOf(
      InvalidRequest,
    );
    expect(await ledger.periodSummary(claim.scope)).toEqual(before);
  });

  it('G9 refuses a no-claim credit to `released` or `reserved`; a guarded debit still works', async () => {
    const claim = await fx.paidClaim();
    const before = await ledger.periodSummary(claim.scope);
    for (const kind of ['released', 'reserved'] as const) {
      await expect(post(claim.scope, 'generic', 'source', kind, 1n)).rejects.toBeInstanceOf(
        InvalidRequest,
      );
    }
    expect(await ledger.periodSummary(claim.scope)).toEqual(before);

    expect(await post(claim.scope, 'reserve', 'reserved', 'source', 1n)).toMatchObject({
      ok: true,
    });
    expect(await post(claim.scope, 'reserve', 'reserved', 'source', before.unused)).toEqual(
      err({ kind: 'OverCommitted', scope: claim.scope, unusedAfter: -1n }),
    );
  });

  it('G10 refuses settle entries under any other posting kind', async () => {
    const claim = await fx.openedClaim();
    await fx.reserve(claim);
    const before = await ledger.periodSummary(claim.scope);
    const settleAs = (kind: string) =>
      post(claim.scope, kind, 'released', 'reserved', CLAIM, claim.claimId);
    for (const kind of ['refund', 'restore', 'fx_adjustment', 'reserve']) {
      await expect(settleAs(kind)).rejects.toBeInstanceOf(InvalidRequest);
    }
    expect(await ledger.periodSummary(claim.scope)).toEqual(before);
    // The same entries under their own kind go through, so only the kind was refused.
    expect(await settleAs('settle')).toMatchObject({ ok: true });
  });

  it('G11 no caller posting gives back the cap after a reversal in a closed period', async () => {
    const claim = await fx.paidClaim();
    valueOf(await fx.reverse(claim, { currentScope: 'period-later' }));
    const before = await ledger.periodSummary(claim.scope);
    const attempts: [AccountKind, AccountKind][] = [
      ['source', 'restored'],
      ['restored', 'source'],
      ['refunded', 'released'],
    ];
    for (const [debit, credit] of attempts) {
      for (const claimId of [null, claim.claimId]) {
        await expect(
          post(claim.scope, 'restore', debit, credit, CLAIM, claimId),
        ).rejects.toBeInstanceOf(InvalidRequest);
      }
    }
    // The one caller shape that raises `unused`: there is no reserve left to release.
    expect(await ledger.releaseClaim(claim.posting())).toMatchObject({
      ok: false,
      error: { kind: 'ClaimNotReserved' },
    });
    expect((await ledger.periodSummary(claim.scope)).unused).toBe(before.unused);
  });
});

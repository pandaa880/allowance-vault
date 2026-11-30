import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ClaimEvent } from '../../src/domain/claim-lifecycle.js';
import { LockTimeout } from '../../src/domain/errors.js';
import { err, ok, type Result } from '../../src/domain/result.js';
import { createPgLedger, createPgPool, migrate, type ClaimPosting } from '../../src/index.js';
import { ledgerQueries, unitOfWork } from '../../src/infrastructure/pg/queries.js';
import { databaseUrl } from '../support/db.js';
import { holdScopeLock } from '../support/raw.js';

let pool: Pool;
let ledger: ReturnType<typeof createPgLedger>;

beforeAll(async () => {
  pool = createPgPool(databaseUrl);
  await migrate(pool);
  ledger = createPgLedger(pool);
});
afterAll(async () => {
  await pool.end();
});

// Every test uses its own scope and claim ids: the tables are append-only, nothing is cleaned up.
const valueOf = <T>(outcome: Result<T, { readonly kind: string }>): T => {
  if (!outcome.ok) throw new Error(`expected ok, got ${outcome.error.kind}`);
  return outcome.value;
};

/** A funded period with one opened claim of `amount`. */
async function openedClaim(amount = 100n, funded = 1000n) {
  const scope = `period-${randomUUID()}`;
  valueOf(
    await ledger.fundAllowance({
      idempotencyKey: randomUUID(),
      scope,
      currency: 'USDC',
      amount: funded,
    }),
  );
  const claim = { claimId: randomUUID(), scope, currency: 'USDC', amount } as const;
  valueOf(await ledger.openClaim(claim));
  const posting = (key = randomUUID()): ClaimPosting => ({ ...claim, idempotencyKey: key });
  return { ...claim, posting };
}

const statusOf = async (claimId: string) => valueOf(await ledger.claimStatus(claimId));
const apply = (claimId: string, event: ClaimEvent) => ledger.applyClaimEvent(claimId, event);

describe('openClaim', () => {
  it('creates a claim once and replays the same record', async () => {
    const claim = { claimId: randomUUID(), scope: 'p-open', currency: 'USDC', amount: 5n } as const;
    expect(await ledger.openClaim(claim)).toEqual(ok({ status: 'created' }));
    expect(await ledger.openClaim(claim)).toEqual(ok({ status: 'replayed' }));
  });

  it('refuses another record under the same claim id', async () => {
    const claim = { claimId: randomUUID(), scope: 'p-open', currency: 'USDC', amount: 5n } as const;
    valueOf(await ledger.openClaim(claim));
    expect(await ledger.openClaim({ ...claim, amount: 6n })).toEqual(
      err({ kind: 'ClaimConflict', claimId: claim.claimId }),
    );
  });

  it('a new claim is `requested` with no transitions', async () => {
    const { claimId } = await openedClaim();
    expect(await statusOf(claimId)).toEqual({ status: { state: 'requested' }, seq: 0 });
  });

  it('an unknown claim id is refused, not invented', async () => {
    const claimId = randomUUID();
    expect(await ledger.claimStatus(claimId)).toEqual(err({ kind: 'UnknownClaim', claimId }));
    expect(await apply(claimId, { type: 'reserved' })).toEqual(
      err({ kind: 'UnknownClaim', claimId }),
    );
  });
});

describe('applyClaimEvent stores status changes only', () => {
  it('records each change with the next seq', async () => {
    const { claimId } = await openedClaim();
    valueOf(await apply(claimId, { type: 'reserved' }));
    valueOf(await apply(claimId, { type: 'submit_unknown' }));
    valueOf(await apply(claimId, { type: 'partner_paid', receiptVerified: false }));
    expect(await statusOf(claimId)).toEqual({
      status: { state: 'paid', receiptVerified: false },
      seq: 3,
    });
  });

  it('a repeated event changes nothing and stores no row', async () => {
    const { claimId } = await openedClaim();
    valueOf(await apply(claimId, { type: 'reserved' }));
    expect(await apply(claimId, { type: 'reserved' })).toEqual(
      ok({ status: { state: 'reserved' }, changed: false }),
    );
    expect((await statusOf(claimId)).seq).toBe(1);
  });

  it('a contradicting event is refused and stores no row', async () => {
    const { claimId } = await openedClaim();
    valueOf(await apply(claimId, { type: 'reserve_refused' }));
    expect(await apply(claimId, { type: 'partner_paid', receiptVerified: true })).toEqual(
      err({ kind: 'IllegalTransition', from: 'failed', event: 'partner_paid' }),
    );
    expect(await statusOf(claimId)).toEqual({
      status: { state: 'failed', reason: 'reserve_refused' },
      seq: 1,
    });
  });

  it('a signed receipt upgrades an unverified `paid` as a new row', async () => {
    const { claimId } = await openedClaim();
    valueOf(await apply(claimId, { type: 'reserved' }));
    valueOf(await apply(claimId, { type: 'partner_paid', receiptVerified: false }));
    valueOf(await apply(claimId, { type: 'partner_paid', receiptVerified: true }));
    expect(await statusOf(claimId)).toEqual({
      status: { state: 'paid', receiptVerified: true },
      seq: 3,
    });
  });

  it('ten concurrent writers of the same event store exactly one row', async () => {
    const { claimId } = await openedClaim();
    const outcomes = await Promise.all(
      Array.from({ length: 10 }, () => apply(claimId, { type: 'reserved' })),
    );
    expect(outcomes.filter((o) => o.ok && o.value.changed)).toHaveLength(1);
    expect(outcomes.every((o) => o.ok)).toBe(true);
    expect((await statusOf(claimId)).seq).toBe(1);
  });
});

describe('settle and release postings', () => {
  it('settle moves reserved to released and leaves `unused` alone', async () => {
    const claim = await openedClaim(100n, 1000n);
    valueOf(await ledger.reserveClaim(claim.posting()));
    valueOf(await ledger.settleClaim(claim.posting()));
    expect(await ledger.periodSummary(claim.scope)).toMatchObject({
      reserved: 0n,
      released: 100n,
      unused: 900n,
    });
  });

  it('release gives the amount back to the period cap', async () => {
    const claim = await openedClaim(100n, 1000n);
    valueOf(await ledger.reserveClaim(claim.posting()));
    valueOf(await ledger.releaseClaim(claim.posting()));
    expect(await ledger.periodSummary(claim.scope)).toMatchObject({
      reserved: 0n,
      released: 0n,
      unused: 1000n,
    });
  });

  it('replaying a settle with the same key posts nothing new', async () => {
    const claim = await openedClaim();
    valueOf(await ledger.reserveClaim(claim.posting()));
    const key = randomUUID();
    const first = valueOf(await ledger.settleClaim(claim.posting(key)));
    expect(await ledger.settleClaim(claim.posting(key))).toEqual(
      ok({ status: 'replayed', txnId: first.txnId }),
    );
  });
});

describe('L1: a claim pays out at most once (ledger guard)', () => {
  it('a second settle under a new key (a double payout) is refused', async () => {
    const claim = await openedClaim();
    valueOf(await ledger.reserveClaim(claim.posting()));
    valueOf(await ledger.settleClaim(claim.posting(`settle:${claim.claimId}:payout-1`)));
    expect(await ledger.settleClaim(claim.posting(`settle:${claim.claimId}:payout-2`))).toEqual(
      err({ kind: 'ClaimNotReserved', claimId: claim.claimId, reservedAfter: -100n }),
    );
    expect(await ledger.periodSummary(claim.scope)).toMatchObject({ released: 100n });
  });

  it('a release after a settle is refused', async () => {
    const claim = await openedClaim();
    valueOf(await ledger.reserveClaim(claim.posting()));
    valueOf(await ledger.settleClaim(claim.posting()));
    expect(await ledger.releaseClaim(claim.posting())).toMatchObject(
      err({ kind: 'ClaimNotReserved' }),
    );
  });

  it('a settle without a reserve is refused', async () => {
    const claim = await openedClaim();
    expect(await ledger.settleClaim(claim.posting())).toMatchObject(
      err({ kind: 'ClaimNotReserved' }),
    );
  });

  it('a second reserve for an opened claim is refused', async () => {
    const claim = await openedClaim(100n, 1000n);
    valueOf(await ledger.reserveClaim(claim.posting()));
    expect(await ledger.reserveClaim(claim.posting())).toEqual(
      err({ kind: 'ClaimOverReserved', claimId: claim.claimId, reservedAfter: 200n }),
    );
  });

  it('two concurrent settles under different keys: exactly one goes through', async () => {
    const claim = await openedClaim();
    valueOf(await ledger.reserveClaim(claim.posting()));
    const outcomes = await Promise.all([
      ledger.settleClaim(claim.posting()),
      ledger.settleClaim(claim.posting()),
    ]);
    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
    expect(outcomes.filter((o) => !o.ok && o.error.kind === 'ClaimNotReserved')).toHaveLength(1);
    expect(await ledger.periodSummary(claim.scope)).toMatchObject({ reserved: 0n, released: 100n });
  });
});

// A race between two fast postings rarely overlaps, so holding the lock is the reliable proof:
// while another transaction holds `claim:<id>`, a writer of that claim must wait and give up.
const impatient = () => createPgLedger(pool, { lockTimeout: '200ms', maxAttempts: 1 });

/** Runs `work` while another connection holds the claim's lock; returns what `work` returned. */
async function withClaimLockHeld<T>(claimId: string, work: () => Promise<T>): Promise<T> {
  const holder = await pool.connect();
  try {
    await holder.query(unitOfWork.begin);
    await holdScopeLock(holder, `claim:${claimId}`);
    return await work();
  } finally {
    await holder.query(unitOfWork.rollback);
    holder.release();
  }
}

describe('writers of one claim serialise on the claim lock, whatever scope they name', () => {
  it('a settle that names another scope still waits for the claim', async () => {
    const claim = await openedClaim();
    valueOf(await ledger.reserveClaim(claim.posting()));
    const otherScope = `period-${randomUUID()}`;
    const settle = withClaimLockHeld(claim.claimId, () =>
      impatient().settleClaim({ ...claim.posting(), scope: otherScope }),
    );
    await expect(settle).rejects.toBeInstanceOf(LockTimeout);
  });

  it('applyClaimEvent waits for the claim', async () => {
    const { claimId } = await openedClaim();
    const applied = withClaimLockHeld(claimId, () =>
      impatient().applyClaimEvent(claimId, { type: 'reserved' }),
    );
    await expect(applied).rejects.toBeInstanceOf(LockTimeout);
  });

  it('a posting without a claim id does not take any claim lock', async () => {
    const claim = await openedClaim();
    const funded = await withClaimLockHeld(claim.claimId, () =>
      impatient().fundAllowance({
        idempotencyKey: randomUUID(),
        scope: claim.scope,
        currency: 'USDC',
        amount: 1n,
      }),
    );
    expect(funded.ok).toBe(true);
  });
});

const insertRow = (values: readonly unknown[]) =>
  pool.query(ledgerQueries.insertClaimTransition, [...values]);

describe('the database refuses bad history on its own', () => {
  it('`paid` without the receipt flag', async () => {
    const { claimId } = await openedClaim();
    await expect(
      insertRow([claimId, 1, 'reserved', 'partner_paid', 'paid', null, null]),
    ).rejects.toThrow(/claim_transitions_detail_ck/);
  });

  it('`failed` without a reason', async () => {
    const { claimId } = await openedClaim();
    await expect(
      insertRow([claimId, 1, 'reserved', 'partner_failed', 'failed', null, null]),
    ).rejects.toThrow(/claim_transitions_detail_ck/);
  });

  it('a second row with the same seq (a forked history)', async () => {
    const { claimId } = await openedClaim();
    await insertRow([claimId, 1, 'requested', 'reserved', 'reserved', null, null]);
    await expect(
      insertRow([claimId, 1, 'requested', 'reserve_refused', 'failed', null, 'reserve_refused']),
    ).rejects.toThrow(/claim_transitions_pkey/);
  });

  it('a transition for a claim that was never opened', async () => {
    await expect(
      insertRow([randomUUID(), 1, 'requested', 'reserved', 'reserved', null, null]),
    ).rejects.toThrow(/claim_transitions_claim_fk/);
  });
});

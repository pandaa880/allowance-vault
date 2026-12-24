/** How long each claim has been where it is: the facts the stuck rule reads. */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgLedger, createPgLedgerReader, createPgPool, migrate } from '../../src/index.js';
import { databaseUrl } from '../support/db.js';
import { reversalFixtures, valueOf } from '../support/reversal-fixtures.js';
import { inspect } from '../support/sql.js';

const HOLD_TTL_MS = 3_600_000;

const pool = createPgPool(databaseUrl);
const ledger = createPgLedger(pool);
const fixtures = reversalFixtures(ledger);

beforeAll(async () => {
  await migrate(pool);
});
afterAll(async () => {
  await pool.end();
});

const read = (claimIds: readonly string[]) => createPgLedgerReader(pool).claimTimes({ claimIds });
const readOne = async (claimId: string) => (await read([claimId])).claims[0];

/** When each row of the claim was written: its creation first, then every move. */
async function timeline(claimId: string) {
  const { rows } = await pool.query(inspect.claimTimeline, [claimId]);
  return rows.map((row: { to_state: string; at: string }) => ({
    state: row.to_state,
    at: Number(row.at),
  }));
}

/** A later millisecond, so two rows cannot share a time. */
const tick = () => delay(5);

async function unknownClaim() {
  const claim = await fixtures.openedClaim();
  await tick();
  await fixtures.reserve(claim);
  await tick();
  valueOf(await ledger.applyClaimEvent(claim.claimId, { type: 'submit_unknown' }));
  return claim;
}

describe('LedgerReader.claimTimes', () => {
  it('T1 reads a claim with no move as requested since its creation', async () => {
    const { claimId } = await fixtures.openedClaim();
    const [created] = await timeline(claimId);
    expect(await readOne(claimId)).toEqual({
      claimId,
      state: 'requested',
      sinceMs: created?.at,
      holdEndsAtMs: null,
    });
  });

  it('T2 counts from the newest move', async () => {
    const { claimId } = await unknownClaim();
    const newest = (await timeline(claimId)).at(-1);
    expect(await readOne(claimId)).toMatchObject({
      state: 'payout_unknown',
      sinceMs: newest?.at,
      holdEndsAtMs: null,
    });
  });

  it('T3 counts a repeated state from the start of the unbroken run', async () => {
    const { claimId } = await unknownClaim();
    const first = (await timeline(claimId)).at(-1);
    await tick();
    await pool.query(inspect.repeatUnknown, [claimId]);
    const rows = await timeline(claimId);
    expect(rows.at(-1)?.at).toBeGreaterThan(first?.at ?? Infinity);
    expect(await readOne(claimId)).toMatchObject({ state: 'payout_unknown', sinceMs: first?.at });
  });

  it('T4 ends a hold one TTL after the FIRST hold, also after a re-confirm', async () => {
    const claim = await fixtures.openedClaim();
    const { claimId } = claim;
    valueOf(
      await ledger.recordFxTerms({
        claimId,
        terms: { policyId: 'inr-default', policyVersion: 1, bandBps: 100, holdTtlMs: HOLD_TTL_MS },
        ratePaisePerUsdc: 8_345n,
      }),
    );
    await fixtures.reserve(claim);
    const move = async (type: 'fx_hold' | 'reconfirmed') => {
      await tick();
      valueOf(await ledger.applyClaimEvent(claimId, { type }));
    };
    await move('fx_hold');
    await move('reconfirmed');
    expect(await readOne(claimId)).toMatchObject({ state: 'reserved', holdEndsAtMs: null });
    await move('fx_hold');
    const holds = (await timeline(claimId)).filter((row) => row.state === 'fx_hold');
    expect(holds).toHaveLength(2);
    expect(await readOne(claimId)).toEqual({
      claimId,
      state: 'fx_hold',
      sinceMs: holds[1]?.at,
      holdEndsAtMs: (holds[0]?.at ?? 0) + HOLD_TTL_MS,
    });
  });

  it('T5 leaves out unknown ids and answers an empty question with nothing', async () => {
    const { claimId } = await fixtures.openedClaim();
    const known = await read([randomUUID(), claimId]);
    expect(known.claims.map((c) => c.claimId)).toEqual([claimId]);
    expect((await read([])).claims).toEqual([]);
  });

  it('T6 carries the database time of the read', async () => {
    const { claimId } = await fixtures.openedClaim();
    const [created] = await timeline(claimId);
    await delay(20);
    const first = await read([claimId]);
    await delay(20);
    const second = await read([claimId]);
    expect(first.nowMs).toBeGreaterThanOrEqual((created?.at ?? Infinity) + 20);
    expect(second.nowMs).toBeGreaterThan(first.nowMs);
  });
});

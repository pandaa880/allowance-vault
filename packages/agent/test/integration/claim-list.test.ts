/** The claim list over a real store and ledger. */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { useService, type Sender } from '../support/service-world.js';
import { inspect } from '../support/sql.js';

const MINUTE = 60_000;
const { pool, ledger, sender } = useService();

/** Above the automatic limit, so every one of them waits for an approval. */
let nextAmount = 1_100_000n;
const amount = () => (nextAmount += 1n);

const listOf = async (s: Sender) => {
  const listed = await s.service.listClaims(s.senderId);
  if (!listed.ok) throw new Error(listed.error.kind);
  return listed.value;
};

/** Permitted `later` minutes after now, by the agent's clock: that much younger in the list. */
async function permittedAt(s: Sender, later: number) {
  s.clock.offset = later * MINUTE;
  const claim = await s.permitted(amount());
  return claim;
}

async function reserved(s: Sender, later = 0) {
  const claim = await permittedAt(s, later);
  await claim.ledger.open();
  await claim.ledger.reserve();
  await claim.ledger.reserved();
  return claim;
}

async function held(s: Sender) {
  const claim = await permittedAt(s, 0);
  await claim.ledger.open();
  const terms = await ledger.recordFxTerms({
    claimId: claim.claimId,
    terms: { policyId: 'inr-default', policyVersion: 1, bandBps: 100, holdTtlMs: 60 * MINUTE },
    ratePaisePerUsdc: 8_469n,
  });
  expect(terms.ok).toBe(true);
  await claim.ledger.reserve();
  await claim.ledger.reserved();
  const moved = await ledger.applyClaimEvent(claim.claimId, { type: 'fx_hold' });
  expect(moved.ok).toBe(true);
  return claim;
}

async function past(s: Sender) {
  const claim = await permittedAt(s, 0);
  await claim.ledger.settled();
  return claim;
}

describe('listClaims', () => {
  it('L1 gives each claim its group and the reason for it', async () => {
    const s = await sender();
    const stuck = await permittedAt(s, 0);
    const active = await reserved(s);
    const hold = await held(s);
    const done = await past(s);
    // Past the 30 minutes on the agent's clock: the ledger's claims must be aged by its own.
    const fresh = await permittedAt(s, 40);
    const listed = await listOf(s);
    const seen = Object.fromEntries(listed.map((c) => [c.claimId, [c.health, c.state]]));
    expect(seen).toEqual({
      [stuck.claimId]: ['stuck', 'not_started'],
      [fresh.claimId]: ['active', 'not_started'],
      [active.claimId]: ['active', 'reserved'],
      [hold.claimId]: ['active', 'fx_hold'],
      [done.claimId]: ['past', 'paid'],
    });
    expect(listed.find((c) => c.claimId === hold.claimId)?.holdEndsAtMs).toBeGreaterThan(0);
    expect(listed.find((c) => c.claimId === stuck.claimId)).toMatchObject({
      proposalId: stuck.proposalId,
      recipientName: 'Aarav',
      amount: expect.any(BigInt),
    });
  });

  it('L2 leaves out proposals that are waiting, denied or closed', async () => {
    const s = await sender();
    const waiting = await s.submit(s.message(amount()));
    const denied = await s.submit(s.message(999_000_000n));
    const closed = await s.submit(s.message(amount()));
    await s.service.reject(s.senderId, closed.proposalId);
    expect([waiting.state, denied.state]).toEqual(['awaiting_approval', 'denied']);
    expect(await listOf(s)).toEqual([]);
  });

  it('L3 shows only the asked sender', async () => {
    const [a, b] = [await sender(), await sender()];
    const mine = await a.permitted(amount());
    await b.permitted(amount());
    expect((await listOf(a)).map((c) => c.claimId)).toEqual([mine.claimId]);
  });

  it('L4 writes nothing and starts nothing', async () => {
    const s = await sender();
    await permittedAt(s, 0);
    await reserved(s);
    await s.submit(s.message(amount()));
    s.starter.calls.length = 0;
    const rows = async () => (await pool.query(inspect.senderWrites, [s.senderId])).rows;
    const before = await rows();
    s.clock.offset = 48 * 60 * MINUTE;
    await listOf(s);
    expect(await rows()).toEqual(before);
    expect(s.starter.calls).toEqual([]);
  });

  it('L5 refuses a bad sender id with a typed error', async () => {
    const s = await sender();
    expect(await s.service.listClaims(`bad ${randomUUID()}`)).toEqual({
      ok: false,
      error: { kind: 'InvalidIdentifier' },
    });
  });

  it('L6 orders stuck (oldest first), then active, then past (newest first)', async () => {
    const s = await sender();
    // Made in the reverse of the wanted order where age decides it.
    const oldPast = await past(s);
    await delay(5);
    const newPast = await past(s);
    const youngStuck = await permittedAt(s, 1);
    const oldStuck = await permittedAt(s, 0);
    const active = await permittedAt(s, 20);
    s.clock.offset = 20 * MINUTE;
    expect((await listOf(s)).map((c) => c.claimId)).toEqual(
      [oldStuck, youngStuck, active, newPast, oldPast].map((c) => c.claimId),
    );
  });
});

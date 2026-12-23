import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { NewDecision } from '../../src/application/ports.js';
import { DECISION_STATES, FINAL_STATES } from '../../src/domain/proposal.js';
import { attacks, CHECK_VIOLATION, UNIQUE_VIOLATION } from '../support/sql.js';
import {
  decision,
  race,
  rawInsert,
  statesOf,
  storedProposal,
  useStore,
  type Target,
} from '../support/world.js';

const { pool, store } = useStore();

const append = (target: Target, row: NewDecision) =>
  store.withSenderLock(target.senderId, (tx) => tx.appendDecision(row));

const racedInsert = (target: Target, seq: number, state: NewDecision['state']) => {
  const row = decision(target.proposalId, state);
  return (client: Parameters<typeof rawInsert>[0]) => rawInsert(client, target, seq, row);
};

/** A first decision the database must refuse with a CHECK. */
const invalidInsert = async (state: NewDecision['state'], extra: Partial<NewDecision>) => {
  const target = await storedProposal(store);
  return rawInsert(pool, target, 1, decision(target.proposalId, state, extra));
};

const violates = (constraint: string) => ({ code: CHECK_VIOLATION, constraint });

describe('decisions', () => {
  it('D1 are numbered in order and the newest is the state', async () => {
    const target = await storedProposal(store);
    const seqs = [];
    for (const state of ['awaiting_approval', 'awaiting_approval', 'permitted'] as const) {
      seqs.push(await append(target, decision(target.proposalId, state)));
    }
    expect(seqs).toEqual([1, 2, 3]);
    const { proposals } = await store.withSenderLock(target.senderId, (tx) => tx.readSnapshot());
    expect(proposals).toMatchObject([{ decision: { seq: 3, state: 'permitted' } }]);
  });

  it('round-trips every field, with bigint facts as digit strings', async () => {
    const target = await storedProposal(store);
    const row = decision(target.proposalId, 'permitted');
    await append(target, row);
    const { proposals } = await store.withSenderLock(target.senderId, (tx) => tx.readSnapshot());
    expect(proposals[0]?.decision).toEqual({ ...row, seq: 1, facts: { unusedCap: '1000000' } });
  });

  it('refuses a decision or an attempt for another sender’s proposal', async () => {
    const mine = await storedProposal(store);
    const theirs = await storedProposal(store);
    await expect(append(mine, decision(theirs.proposalId, 'denied'))).rejects.toThrow(
      /for this sender/,
    );
    await expect(
      store.withSenderLock(mine.senderId, (tx) =>
        tx.addModelAttempt({
          proposalId: theirs.proposalId,
          attempt: 1,
          modelId: 'm',
          outcome: 'failed',
          response: null,
        }),
      ),
    ).rejects.toThrow(/for this sender/);
    expect(await statesOf(pool, theirs.proposalId)).toEqual([]);
  });

  describe.each(FINAL_STATES)('D2 after %s', (final) => {
    it.each(DECISION_STATES)('the database refuses %s', async (next) => {
      const target = await storedProposal(store);
      await rawInsert(pool, target, 1, decision(target.proposalId, final));
      await expect(rawInsert(pool, target, 2, decision(target.proposalId, next))).rejects.toThrow(
        /is final/,
      );
    });
  });

  it('D2 still refuses in replica mode', async () => {
    const target = await storedProposal(store);
    await rawInsert(pool, target, 1, decision(target.proposalId, 'denied'));
    const client = await pool.connect();
    try {
      await client.query(attacks.replicaModeOn);
      await expect(
        rawInsert(client, target, 2, decision(target.proposalId, 'permitted')),
      ).rejects.toThrow(/is final/);
    } finally {
      await client.query(attacks.replicaModeOff);
      client.release();
    }
  });

  it('D3 two raw final decisions: the second is refused', async () => {
    const target = await storedProposal(store);
    await rawInsert(pool, target, 1, decision(target.proposalId, 'permitted'));
    await expect(rawInsert(pool, target, 2, decision(target.proposalId, 'denied'))).rejects.toThrow(
      /is final/,
    );
  });

  describe.each([1, 2])('raced without the sender lock, second writer using seq %i', (seq) => {
    it.each([
      ['permitted', 'permitted'],
      ['permitted', 'denied'],
      ['denied', 'permitted'],
      ['closed', 'permitted'],
    ] as const)('D3 %s then %s: one commits', async (first, second) => {
      const target = await storedProposal(store);
      const outcome = await race(
        pool,
        racedInsert(target, 1, first),
        racedInsert(target, seq, second),
      );
      expect(outcome).toBe('first only');
      expect(await statesOf(pool, target.proposalId)).toEqual([{ seq: 1, state: first }]);
    });

    it.each(FINAL_STATES)('D4 awaiting_approval raced after %s is refused', async (final) => {
      const target = await storedProposal(store);
      const outcome = await race(
        pool,
        racedInsert(target, 1, final),
        racedInsert(target, seq, 'awaiting_approval'),
      );
      expect(outcome).toBe('first only');
      expect(await statesOf(pool, target.proposalId)).toEqual([{ seq: 1, state: final }]);
    });
  });

  it.each(FINAL_STATES)('D4 %s raced after awaiting_approval ends last', async (final) => {
    const target = await storedProposal(store);
    const outcome = await race(
      pool,
      racedInsert(target, 1, 'awaiting_approval'),
      racedInsert(target, 2, final),
    );
    expect(outcome).toBe('both');
    expect(await statesOf(pool, target.proposalId)).toEqual([
      { seq: 1, state: 'awaiting_approval' },
      { seq: 2, state: final },
    ]);
  });

  it('D4 a repeatable-read writer cannot add after a final it does not see', async () => {
    for (const seq of [1, 2]) {
      const target = await storedProposal(store);
      const outcome = await race(
        pool,
        racedInsert(target, 1, 'denied'),
        racedInsert(target, seq, 'awaiting_approval'),
        attacks.beginRepeatableRead,
      );
      expect(outcome).toBe('first only');
      expect(await statesOf(pool, target.proposalId)).toEqual([{ seq: 1, state: 'denied' }]);
    }
  });

  it.each([
    ['seq 0', 0],
    ['a gap', 3],
    ['a duplicate', 1],
  ])('D5 the database refuses %s', async (_name, seq) => {
    const target = await storedProposal(store);
    await rawInsert(pool, target, 1, decision(target.proposalId, 'awaiting_approval'));
    await expect(
      rawInsert(pool, target, seq, decision(target.proposalId, 'awaiting_approval')),
    ).rejects.toThrow(/not the next one/);
  });

  it('D5 refuses a first decision that is not seq 1', async () => {
    const target = await storedProposal(store);
    await expect(
      rawInsert(pool, target, 2, decision(target.proposalId, 'awaiting_approval')),
    ).rejects.toThrow(/not the next one/);
  });

  it('D6 refuses permitted without a claim id', async () => {
    await expect(invalidInsert('permitted', { claimId: null })).rejects.toMatchObject(
      violates('decisions_claim_state_ck'),
    );
  });

  it.each(['awaiting_approval', 'denied', 'closed'] as const)(
    'D6 refuses a claim id on %s',
    async (state) => {
      await expect(invalidInsert(state, { claimId: randomUUID() })).rejects.toMatchObject(
        violates('decisions_claim_state_ck'),
      );
    },
  );

  it('D6 refuses one claim id on two proposals', async () => {
    const claimId = randomUUID();
    const first = await storedProposal(store);
    const second = await storedProposal(store);
    await rawInsert(pool, first, 1, decision(first.proposalId, 'permitted', { claimId }));
    await expect(
      rawInsert(pool, second, 1, decision(second.proposalId, 'permitted', { claimId })),
    ).rejects.toMatchObject({ code: UNIQUE_VIOLATION, constraint: 'decisions_claim_uq' });
  });

  it.each<[string, Partial<NewDecision>, string]>([
    ['a recipient', { recipient: null }, 'decisions_permitted_ck'],
    ['a route', { route: null }, 'decisions_permitted_ck'],
    ['a period', { period: null }, 'decisions_permitted_ck'],
    ['a scope', { scope: null }, 'decisions_permitted_ck'],
    ['a policy hash', { policyHash: null }, 'decisions_permitted_ck'],
    ['a policy version', { policyVersion: null }, 'decisions_permitted_ck'],
    ['a rate on PARTNER', { rate: null }, 'decisions_partner_rate_ck'],
    ['a verdict', { verdict: null }, 'decisions_verdict_state_ck'],
  ])('D7 refuses permitted without %s', async (_name, extra, constraint) => {
    await expect(invalidInsert('permitted', extra)).rejects.toMatchObject(violates(constraint));
  });

  it('D7 refuses permitted with a deny verdict', async () => {
    await expect(invalidInsert('permitted', { verdict: 'deny' })).rejects.toMatchObject(
      violates('decisions_verdict_state_ck'),
    );
  });
});

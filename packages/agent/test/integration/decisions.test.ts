import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { NewDecision } from '../../src/application/ports.js';
import { DECISION_STATES, FINAL_STATES } from '../../src/domain/proposal.js';
import { PgAgentStore } from '../../src/infrastructure/pg/pg-agent-store.js';
import { unitOfWork } from '../../src/infrastructure/pg/queries.js';
import { attacks, CHECK_VIOLATION, UNIQUE_VIOLATION } from '../support/sql.js';
import {
  awaiting,
  decision,
  following,
  insertProposal,
  newProposal,
  newSender,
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

const insertOf =
  (target: Target, seq: number, row: NewDecision) => (client: Parameters<typeof rawInsert>[0]) =>
    rawInsert(client, target, seq, row);

const only = (first: string) => [
  { seq: 1, state: 'awaiting_approval' },
  { seq: 2, state: first },
];

/** A decision after an `awaiting_approval`, which the database must refuse with a CHECK. */
const invalidInsert = async (state: NewDecision['state'], extra: Partial<NewDecision>) => {
  const target = await storedProposal(store);
  const before = await awaiting(pool, target);
  return rawInsert(pool, target, 2, before.after(state, extra));
};

const violates = (constraint: string) => ({ code: CHECK_VIOLATION, constraint });

const finalRefusal = (target: Target, state: string) => ({
  code: 'P0001',
  message: `proposal ${target.proposalId} is final (${state}): no decision may follow`,
});

describe('decisions', () => {
  it('D1 are numbered in order and the newest is the state', async () => {
    const target = await storedProposal(store);
    const first = decision(target.proposalId, 'awaiting_approval');
    const second = decision(target.proposalId, 'awaiting_approval');
    const third = following(target, second.decisionId)('permitted');
    const seqs = [];
    for (const row of [first, second, third]) seqs.push(await append(target, row));
    expect(seqs).toEqual([1, 2, 3]);
    const { proposals } = await store.withSenderLock(target.senderId, (tx) => tx.readSnapshot());
    expect(proposals).toMatchObject([
      { decision: { seq: 3, state: 'permitted', approvedDecisionId: second.decisionId } },
    ]);
  });

  it('keeps the time of the first decision, where approval expiry counts from', async () => {
    const senderId = newSender();
    const proposal = newProposal();
    const submit = () => store.withSenderLock(senderId, (tx) => insertProposal(tx, proposal));
    expect(await submit()).toMatchObject({ firstDecidedAt: null });
    await store.withSenderLock(senderId, async (tx) => {
      for (const decidedAt of [1_800_000_000_000, 1_800_000_500_000]) {
        await tx.appendDecision(decision(proposal.proposalId, 'awaiting_approval', { decidedAt }));
      }
    });
    const expected = { firstDecidedAt: 1_800_000_000_000 };
    expect(await submit()).toMatchObject(expected);
    const { proposals } = await store.withSenderLock(senderId, (tx) => tx.readSnapshot());
    expect(proposals).toMatchObject([expected]);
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
      const last = (await awaiting(pool, target)).after(final);
      await rawInsert(pool, target, 2, last);
      await expect(
        rawInsert(pool, target, 3, following(target, last.decisionId)(next)),
      ).rejects.toMatchObject(finalRefusal(target, final));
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
    await expect(
      rawInsert(pool, target, 2, decision(target.proposalId, 'denied')),
    ).rejects.toMatchObject(finalRefusal(target, 'permitted'));
  });

  describe.each([2, 3])('raced without the sender lock, second writer using seq %i', (seq) => {
    const raceAfterAwaiting = async (first: NewDecision['state'], second: NewDecision['state']) => {
      const target = await storedProposal(store);
      const before = await awaiting(pool, target);
      const winner = before.after(first);
      const outcome = await race(
        pool,
        insertOf(target, 2, winner),
        insertOf(target, seq, following(target, winner.decisionId)(second)),
      );
      return {
        outcome,
        refusal: finalRefusal(target, first),
        states: await statesOf(pool, target.proposalId),
      };
    };
    it.each([
      ['permitted', 'permitted'],
      ['permitted', 'denied'],
      ['denied', 'permitted'],
      ['closed', 'permitted'],
    ] as const)('D3 %s then %s: one commits', async (first, second) => {
      const { outcome, refusal, states } = await raceAfterAwaiting(first, second);
      expect(outcome).toMatchObject(refusal);
      expect(states).toEqual(only(first));
    });

    it.each(FINAL_STATES)('D4 awaiting_approval raced after %s is refused', async (final) => {
      const { outcome, refusal, states } = await raceAfterAwaiting(final, 'awaiting_approval');
      expect(outcome).toMatchObject(refusal);
      expect(states).toEqual(only(final));
    });
  });

  it.each(FINAL_STATES)('D4 %s raced after awaiting_approval ends last', async (final) => {
    const target = await storedProposal(store);
    const before = decision(target.proposalId, 'awaiting_approval');
    const outcome = await race(
      pool,
      insertOf(target, 1, before),
      insertOf(target, 2, following(target, before.decisionId)(final)),
    );
    expect(outcome).toBe('both');
    expect(await statesOf(pool, target.proposalId)).toEqual([
      { seq: 1, state: 'awaiting_approval' },
      { seq: 2, state: final },
    ]);
  });

  it.each([
    [2, { code: UNIQUE_VIOLATION, constraint: 'decisions_proposal_seq_uq' }],
    [3, { code: 'P0001', message: expect.stringMatching(/seq 3 .* is not the next one/) }],
  ])(
    'D4 a repeatable-read writer cannot add seq %i after a final it does not see',
    async (seq, refusal) => {
      const target = await storedProposal(store);
      const before = await awaiting(pool, target);
      const outcome = await race(
        pool,
        insertOf(target, 2, before.after('denied')),
        insertOf(target, seq, before.after('awaiting_approval')),
        attacks.beginRepeatableRead,
      );
      expect(outcome).toMatchObject(refusal);
      expect(await statesOf(pool, target.proposalId)).toHaveLength(2);
    },
  );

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

  it.each<[string, Partial<NewDecision>]>([
    ['a needs_approval verdict', { verdict: 'needs_approval' }],
    ['a reason', { reasons: ['no_earlier_payout'] }],
  ])('refuses a first decision that permits with %s', async (_name, extra) => {
    const target = await storedProposal(store);
    await expect(
      rawInsert(pool, target, 1, decision(target.proposalId, 'permitted', extra)),
    ).rejects.toThrow(/permits without auto/);
  });

  it('refuses a first decision that closes', async () => {
    const target = await storedProposal(store);
    await expect(rawInsert(pool, target, 1, decision(target.proposalId, 'closed'))).rejects.toThrow(
      /cannot close/,
    );
  });

  it('refuses permitted after seq 1 without the approved decision', async () => {
    await expect(invalidInsert('permitted', { approvedDecisionId: null })).rejects.toMatchObject(
      violates('decisions_approved_ck'),
    );
  });

  it.each(['awaiting_approval', 'denied', 'closed'] as const)(
    'refuses an approved decision on %s',
    async (state) => {
      const target = await storedProposal(store);
      const before = await awaiting(pool, target);
      await expect(
        rawInsert(pool, target, 2, before.after(state, { approvedDecisionId: before.id })),
      ).rejects.toMatchObject(violates('decisions_approved_ck'));
    },
  );

  it('refuses an approval of anything but the newest decision', async () => {
    const target = await storedProposal(store);
    const before = await awaiting(pool, target);
    await rawInsert(pool, target, 2, before.after('awaiting_approval'));
    for (const approvedDecisionId of [before.id, randomUUID()]) {
      await expect(
        rawInsert(pool, target, 3, before.after('permitted', { approvedDecisionId })),
      ).rejects.toThrow(/not the newest one/);
    }
  });

  it('refuses a first decision that approves something', async () => {
    const target = await storedProposal(store);
    const row = decision(target.proposalId, 'permitted', { approvedDecisionId: randomUUID() });
    await expect(rawInsert(pool, target, 1, row)).rejects.toThrow(/not the newest one/);
  });

  it.each(['awaiting_approval', 'denied', 'permitted'] as const)(
    'refuses %s with another route than the message asked for',
    async (state) => {
      const target = await storedProposal(store);
      await expect(
        rawInsert(pool, target, 1, decision(target.proposalId, state, { route: 'WALLET' })),
      ).rejects.toThrow(/differs from the requested route/);
    },
  );

  it('accepts the copied route of a repeat', async () => {
    const senderId = newSender();
    const proposal = newProposal({
      request: { kind: 'repeat', paymentId: randomUUID(), amount: 1n },
    });
    await store.withSenderLock(senderId, async (tx) => {
      await insertProposal(tx, proposal);
      await tx.appendDecision(decision(proposal.proposalId, 'permitted', { route: 'WALLET' }));
    });
    expect(await statesOf(pool, proposal.proposalId)).toHaveLength(1);
  });

  it('does not block a model attempt while a decision is being written', async () => {
    const target = await storedProposal(store);
    const writer = await pool.connect();
    try {
      await writer.query(unitOfWork.begin);
      await rawInsert(writer, target, 1, decision(target.proposalId, 'denied'));
      const patient = new PgAgentStore(pool, { lockTimeout: '500ms' });
      const attempt = patient.withSenderLock(target.senderId, (tx) =>
        tx.addModelAttempt({
          proposalId: target.proposalId,
          attempt: 1,
          modelId: 'm',
          outcome: 'failed',
          response: null,
        }),
      );
      await expect(attempt).resolves.toBeUndefined();
    } finally {
      await writer.query(unitOfWork.rollback);
      writer.release();
    }
  });
});

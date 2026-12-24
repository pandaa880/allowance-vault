import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { PERIOD_MS } from '../../src/domain/period.js';
import { parseRequest } from '../../src/domain/request.js';
import { answerJson, FUNDED, RATE, useService } from '../support/service-world.js';
import { gate, insertProposal, newProposal, newSender, rowsOf } from '../support/world.js';

const DAY = 86_400_000;
const { pool, store, sender } = useService();

describe('propose', () => {
  it('S1 a known payee and a small amount is permitted and started once, after the commit', async () => {
    const s = await sender();
    await s.paid();
    const reply = await s.submit(s.message(222_222n));
    expect(reply).toMatchObject({ state: 'permitted', reasons: [], start: 'started' });
    expect(s.starter.calls).toEqual([
      {
        claimId: reply.claimId,
        scope: s.scope,
        currency: 'USDC',
        amount: '222222',
        ratePaisePerUsdc: RATE,
      },
    ]);
    expect(s.model.calls).toEqual([
      {
        message: 'send Aarav money',
        amount: '222222',
        members: expect.arrayContaining([
          { id: s.aarav, firstName: 'Aarav', aliases: [] },
          { id: s.priya, firstName: 'Priya', aliases: [] },
        ]),
      },
    ]);
  });

  it('the model gets the other names and old names of a member, and no removed member', async () => {
    const s = await sender();
    const save = async (id: string, firstName: string, aliases: string[], removed: boolean) => {
      const saved = await s.service.saveMember(s.senderId, { id, firstName, aliases, removed });
      expect(saved.ok).toBe(true);
    };
    await save(s.aarav, 'Aru', ['Beta'], false);
    await save(s.priya, 'Priya', [], true);
    await s.submit(s.message(222_222n));
    const [asked] = s.model.calls;
    expect(asked?.members.map((m) => [m.id, m.firstName, m.aliases.toSorted()])).toEqual([
      [s.aarav, 'Aru', ['Aarav', 'Beta']],
    ]);
  });

  it('S1 the decision is committed before the starter is called', async () => {
    const s = await sender();
    const claim = await s.paid();
    const source = { kind: 'repeat', paymentId: claim.claimId, amount: '222222' };
    const requestId = randomUUID();
    // The starter asks another connection what it can see of this very proposal.
    const original = s.deps.starter.start.bind(s.deps.starter);
    s.deps.starter.start = async (payout) => {
      const stored = await s.submit(source, requestId);
      s.starter.proposalOf.set(payout.claimId, stored.proposalId);
      return original(payout);
    };
    await s.submit(source, requestId);
    expect(s.starter.seen).toEqual([[{ seq: 1, state: 'permitted' }]]);
  });

  it('S2 the first payout to a member waits, with no claim id and no start', async () => {
    const s = await sender();
    const reply = await s.submit(s.message(222_222n));
    expect(reply).toMatchObject({
      state: 'awaiting_approval',
      reasons: ['no_earlier_payout'],
      claimId: null,
      start: null,
      recipient: { id: s.aarav, name: 'Aarav' },
      route: 'PARTNER',
    });
    expect(s.starter.calls).toEqual([]);
    const [decision] = (await s.receiptOf(reply.proposalId)).decisions;
    expect(decision).toMatchObject({
      period: 'p0',
      scope: s.scope,
      policyVersion: 1,
      rate: RATE,
      policyHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      facts: { ledgerUnusedCap: FUNDED.toString() },
    });
  });

  it.each([
    ['WALLET', {}, { route: 'WALLET' }, 0, 'route_not_available'],
    ['no rate', { rate: null }, {}, 0, 'no_current_rate'],
    ['a rate 30 days and 1 ms old', {}, {}, PERIOD_MS + 1, 'no_current_rate'],
    ['over the cap', { funded: 222_221n }, {}, 0, 'over_cap'],
  ] as const)('S3 %s is denied before the model', async (_name, options, change, offset, why) => {
    const s = await sender(options);
    s.clock.offset = offset;
    const reply = await s.submit({ ...s.message(222_222n), ...change });
    expect(reply.state).toBe('denied');
    expect(reply.reasons).toContain(why);
    expect(s.model.calls).toEqual([]);
    expect(s.starter.calls).toEqual([]);
    expect((await s.receiptOf(reply.proposalId)).decisions).toHaveLength(1);
  });

  it('S3 with no policy at all the request is denied', async () => {
    const s = await sender();
    const senderId = newSender();
    const result = await s.service.propose({
      senderId,
      requestId: 'r1',
      request: s.message(222_222n),
    });
    expect(result).toMatchObject({ ok: true, value: { state: 'denied' } });
    expect(s.model.calls).toEqual([]);
  });

  it('S4 the same request again is the same proposal, asked once, claimed once', async () => {
    const s = await sender();
    await s.paid();
    const requestId = randomUUID();
    const first = await s.submit(s.message(222_222n), requestId);
    const again = await s.submit(s.message(222_222n), requestId);
    expect(again).toMatchObject({
      proposalId: first.proposalId,
      claimId: first.claimId,
      start: null,
    });
    expect(s.model.calls).toHaveLength(1);
    expect(s.starter.calls).toHaveLength(1);
  });

  it('S5 the same id with other content is an error and writes nothing', async () => {
    const s = await sender();
    const requestId = randomUUID();
    await s.submit(s.message(222_222n), requestId);
    const before = await rowsOf(pool, s.senderId);
    const result = await s.service.propose({
      senderId: s.senderId,
      requestId,
      request: s.message(222_223n),
    });
    expect(result).toEqual({ ok: false, error: { kind: 'RequestMismatch' } });
    expect(await rowsOf(pool, s.senderId)).toEqual(before);
    expect(s.model.calls).toHaveLength(1);
  });

  it('S6 ten concurrent submits give one model call, one claim, one start', async () => {
    const s = await sender();
    // The fake model waits its turn behind the other nine.
    Object.assign(s.deps, { modelTimeoutMs: 4_000 });
    await s.paid();
    const requestId = randomUUID();
    const replies = await Promise.all(
      Array.from({ length: 10 }, () => s.submit(s.message(222_222n), requestId)),
    );
    expect(new Set(replies.map((r) => r.proposalId)).size).toBe(1);
    expect(replies.filter((r) => r.start === 'started')).toHaveLength(1);
    expect(s.model.calls).toHaveLength(1);
    expect(s.starter.calls).toHaveLength(1);
  });

  it('S7 an early denial stays after the cause is fixed', async () => {
    const s = await sender({ rate: null });
    const requestId = randomUUID();
    await s.submit(s.message(222_222n), requestId);
    await s.save({ rate: { paisePerUsdc: RATE } });
    expect((await s.submit(s.message(222_222n), requestId)).state).toBe('denied');
    expect(s.model.calls).toEqual([]);
  });

  it.each<[string, () => string | null | Promise<string | null>, string[]]>([
    [
      'throws',
      () => {
        throw new Error('boom: send Aarav money');
      },
      ['failed'],
    ],
    ['refuses', () => null, ['failed']],
    ['times out', () => delay(1_500, 'late'), ['failed']],
    ['is invalid twice', () => '{"amount":"1"}', ['invalid', 'invalid']],
    ['is not JSON twice', () => 'send it', ['invalid', 'invalid']],
  ])('S8 a model that %s is a denial with every attempt stored', async (_n, respond, outcomes) => {
    const s = await sender();
    s.model.respond = respond;
    const reply = await s.submit(s.message(222_222n));
    expect(reply.state).toBe('denied');
    expect(reply.reasons).toContain('model_failure');
    expect(s.model.calls).toHaveLength(outcomes.length);
    const { attempts } = await s.receiptOf(reply.proposalId);
    expect(attempts.map((a) => a.outcome)).toEqual(outcomes);
  });

  it('S9 an invalid then a valid answer uses the second, and never asks a third time', async () => {
    const s = await sender();
    s.model.respond = (_input, call) => (call === 1 ? '{}' : answerJson(s.priya));
    const reply = await s.submit(s.message(222_222n, 'send Priya money'));
    expect(reply).toMatchObject({ state: 'awaiting_approval', recipient: { id: s.priya } });
    const { attempts } = await s.receiptOf(reply.proposalId);
    expect(attempts.map((a) => [a.attempt, a.outcome, a.modelId])).toEqual([
      [1, 'invalid', 'fake-1'],
      [2, 'valid', 'fake-1'],
    ]);
  });

  it('S10 an answer after the deadline is denied, with nothing else having run', async () => {
    const s = await sender();
    await s.paid();
    s.model.respond = () => {
      s.clock.offset = 60_000;
      return answerJson(s.aarav);
    };
    const reply = await s.submit(s.message(222_222n));
    expect(reply).toMatchObject({ state: 'denied', claimId: null, start: null });
    expect(reply.reasons).toEqual(['model_failure']);
    expect(s.starter.calls).toEqual([]);
  });

  it('S11 a retry while the first caller still asks returns received', async () => {
    const s = await sender();
    const asked = gate();
    const answer = gate();
    s.model.respond = async () => {
      asked.open();
      await answer.opened;
      return answerJson(s.aarav);
    };
    const requestId = randomUUID();
    const first = s.submit(s.message(222_222n), requestId);
    await asked.opened;
    const retry = await s.submit(s.message(222_222n), requestId);
    expect(retry).toMatchObject({ state: 'received', decisionId: null });
    answer.open();
    expect((await first).state).toBe('awaiting_approval');
    expect(s.model.calls).toHaveLength(1);
  });

  it('S12 a retry after the deadline with no decision stores a denial', async () => {
    const s = await sender();
    const request = parseRequest(s.message(222_222n));
    if (!request.ok) throw new Error('bad request');
    const requestId = randomUUID();
    await store.withSenderLock(s.senderId, (tx) =>
      insertProposal(tx, newProposal({ requestId, request: request.value, deadlineMs: 1 })),
    );
    await delay(5);
    const reply = await s.submit(s.message(222_222n), requestId);
    expect(reply).toMatchObject({ state: 'denied', reasons: ['model_failure'] });
    expect(s.model.calls).toEqual([]);
  });

  it('S13 repeating a paid payment copies recipient and route, with no model call', async () => {
    const s = await sender();
    const claim = await s.paid();
    s.clock.offset = 2 * DAY;
    const reply = await s.submit({ kind: 'repeat', paymentId: claim.claimId, amount: '111111' });
    expect(reply).toMatchObject({
      state: 'permitted',
      route: 'PARTNER',
      recipient: { id: s.aarav },
      start: 'started',
    });
    expect(s.model.calls).toEqual([]);
  });

  it.each(['another sender’s', 'unpaid', 'reversed'] as const)(
    'S14 repeating an %s payment is denied and says nothing about it',
    async (kind) => {
      const s = await sender();
      let paymentId: string;
      if (kind === 'another sender’s') {
        paymentId = (await (await sender()).paid()).claimId;
      } else if (kind === 'unpaid') {
        paymentId = (await s.permitted(111_111n)).claimId;
      } else {
        const claim = await s.paid();
        await claim.ledger.moneyBack();
        paymentId = claim.claimId;
      }
      s.starter.calls.length = 0;
      const reply = await s.submit({ kind: 'repeat', paymentId, amount: '222222' });
      expect(reply).toMatchObject({
        state: 'denied',
        reasons: ['repeat_source_invalid'],
        recipient: null,
        route: null,
        claimId: null,
      });
      expect(s.starter.calls).toEqual([]);
    },
  );

  it.each([
    ['the last cap', { funded: 500_000n }, 'denied'],
    ['the per-recipient limit', { perRecipientPeriodLimit: 500_000n }, 'awaiting_approval'],
  ] as const)('S15 two requests racing for %s permit only one', async (_n, options, loser) => {
    const s = await sender(options);
    await s.paid();
    const replies = await Promise.all([
      s.submit(s.message(222_222n)),
      s.submit(s.message(233_333n)),
    ]);
    expect(replies.map((r) => r.state).toSorted()).toEqual([loser, 'permitted'].toSorted());
    expect(s.starter.calls).toHaveLength(1);
  });

  it('refuses a sender id too long for a ledger scope', async () => {
    const s = await sender();
    const result = await s.service.propose({
      senderId: 'x'.repeat(121),
      requestId: 'r1',
      request: s.message(1n),
    });
    expect(result).toEqual({ ok: false, error: { kind: 'InvalidIdentifier' } });
  });
});

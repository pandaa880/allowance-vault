import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { PERIOD_MS } from '../../src/domain/period.js';
import { answerJson, FUNDED, RATE, useService, type Sender } from '../support/service-world.js';
import { gate } from '../support/world.js';

const HOUR = 3_600_000;
const { store, fund, sender, ledger } = useService();

const waiting = async (s: Sender, amount = 222_222n) => {
  const reply = await s.submit(s.message(amount));
  expect(reply.state).toBe('awaiting_approval');
  return reply;
};

/** Spends the period's cap the way another claim in the ledger would. */
const spend = async (s: Sender, amount: bigint) => {
  const record = { claimId: randomUUID(), scope: s.scope, currency: 'USDC', amount } as const;
  await ledger.openClaim(record);
  await ledger.reserveClaim({ ...record, idempotencyKey: randomUUID() });
};

/** Starts both while the sender lock is held elsewhere, so they are sure to overlap. */
async function together<A, B>(s: Sender, first: () => Promise<A>, second: () => Promise<B>) {
  const locked = gate();
  const release = gate();
  const holder = store.withSenderLock(s.senderId, async () => {
    locked.open();
    await release.opened;
  });
  await locked.opened;
  const a = first();
  const b = second();
  await delay(300);
  release.open();
  await holder;
  return Promise.all([a, b]);
}

const refusal = (kind: string) => ({ ok: false, error: { kind } });

/** A repeat of a paid payment with the same amount, so it waits as a `duplicate`. */
const waitingRepeat = async (s: Sender) => {
  const source = await s.paid();
  const reply = await s.submit({ kind: 'repeat', paymentId: source.claimId, amount: '111111' });
  expect(reply).toMatchObject({ state: 'awaiting_approval', reasons: ['duplicate'] });
  return { source, reply };
};

describe('approve, reject, expire', () => {
  it('A1 approving the newest decision permits and starts once', async () => {
    const s = await sender();
    const first = await waiting(s);
    const result = await s.approve(first);
    expect(result).toMatchObject({ ok: true, value: { state: 'permitted', start: 'started' } });
    expect(s.starter.calls).toHaveLength(1);
    expect(s.model.calls).toHaveLength(1);
  });

  it('A2 approving twice, at once and in turn, gives one claim and one start', async () => {
    const s = await sender();
    const first = await waiting(s);
    const both = await together(
      s,
      () => s.approve(first),
      () => s.approve(first),
    );
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(both.find((r) => !r.ok)).toMatchObject(refusal('NotWaiting'));
    expect(await s.approve(first)).toMatchObject(refusal('NotWaiting'));
    expect(s.starter.calls).toHaveLength(1);
  });

  it('A3 approve racing reject: exactly one wins', async () => {
    const s = await sender();
    const first = await waiting(s);
    const results = await together(
      s,
      () => s.approve(first),
      () => s.service.reject(s.senderId, first.proposalId),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(s.starter.calls).toHaveLength(results[0].ok ? 1 : 0);
    expect((await s.receiptOf(first.proposalId)).decisions).toHaveLength(2);
  });

  it('A4 naming an older decision is refused and writes nothing', async () => {
    const s = await sender();
    const first = await waiting(s);
    await s.save({ perPayoutLimit: 900_000n });
    expect(await s.approve(first)).toMatchObject(refusal('ChangedSinceShown'));
    expect(await s.approve(first)).toMatchObject(refusal('StaleDecision'));
    expect((await s.receiptOf(first.proposalId)).decisions).toHaveLength(2);
  });

  it.each<[string, (s: Sender) => Promise<unknown>]>([
    ['policy', (s) => s.save({ perPayoutLimit: 900_000n })],
    ['an equal policy saved again', (s) => s.save({ rate: 'keep' })],
    ['rate', (s) => s.save({ rate: { paisePerUsdc: '8500' } })],
    ['recipient name', (s) => s.member(s.aarav, 'Aaru')],
  ])('A5 a changed %s is stored to be approved again', async (_n, change) => {
    const s = await sender();
    const first = await waiting(s);
    await change(s);
    const result = await s.approve(first);
    expect(result).toMatchObject(refusal('ChangedSinceShown'));
    if (result.ok || !('proposal' in result.error)) throw new Error('expected a refusal');
    const { proposal } = result.error;
    expect(proposal).toMatchObject({ state: 'awaiting_approval', claimId: null });
    expect(proposal.decisionId).not.toBe(first.decisionId);
    expect(s.starter.calls).toEqual([]);
    expect(await s.approve(proposal)).toMatchObject({ ok: true });
  });

  it('A5 a new period is stored to be approved again', async () => {
    const s = await sender();
    s.clock.offset = PERIOD_MS - HOUR;
    await s.save();
    const first = await waiting(s);
    s.clock.offset = PERIOD_MS + HOUR;
    await s.save({ rate: 'keep' });
    await fund(`${s.senderId}:p1`, FUNDED);
    expect(await s.approve(first)).toMatchObject(refusal('ChangedSinceShown'));
    const { decisions } = await s.receiptOf(first.proposalId);
    expect(decisions.map((d) => d.period)).toEqual(['p0', 'p1']);
    expect(s.starter.calls).toEqual([]);
  });

  it('A6 a re-run that says auto after a change is stored as waiting, not permitted', async () => {
    const s = await sender();
    const first = await waiting(s);
    // Another payout to him gets paid, so the only reason shown is gone and the rate is new.
    const other = await s.permitted(111_111n);
    await other.ledger.settled();
    await s.save({ rate: { paisePerUsdc: '8500' } });
    s.starter.calls.length = 0;
    expect(await s.approve(first)).toMatchObject(refusal('ChangedSinceShown'));
    const { decisions } = await s.receiptOf(first.proposalId);
    expect(decisions.at(-1)).toMatchObject({
      state: 'awaiting_approval',
      verdict: 'auto',
      reasons: [],
      claimId: null,
    });
    expect(s.starter.calls).toEqual([]);
  });

  it.each<[string, (s: Sender) => Promise<unknown>]>([
    ['the cap is used up', (s) => spend(s, FUNDED - 222_221n)],
    ['the member is removed', (s) => s.member(s.aarav, 'Aarav', true)],
  ])('A7 %s: denied, and final', async (_n, change) => {
    const s = await sender();
    const first = await waiting(s);
    await change(s);
    expect(await s.approve(first)).toMatchObject(refusal('Denied'));
    expect(await s.approve(first)).toMatchObject(refusal('NotWaiting'));
    expect(s.starter.calls).toEqual([]);
  });

  it('A8 24 h after the first decision it closes, even if re-decided at 23 h', async () => {
    const s = await sender();
    const first = await waiting(s);
    s.clock.offset = 23 * HOUR;
    await s.save({ perPayoutLimit: 900_000n });
    const redecided = await s.approve(first);
    if (redecided.ok || !('proposal' in redecided.error)) throw new Error('expected a refusal');
    s.clock.offset = 24 * HOUR;
    expect(await s.approve(redecided.error.proposal)).toMatchObject({
      ok: false,
      error: { kind: 'Expired', proposal: { state: 'closed' } },
    });
    expect(s.starter.calls).toEqual([]);
  });

  it('A9 another sender’s proposal is unknown', async () => {
    const [mine, theirs] = [await sender(), await sender()];
    const first = await waiting(theirs);
    const { proposalId, decisionId } = first;
    expect(await mine.approve({ proposalId, decisionId })).toMatchObject(
      refusal('UnknownProposal'),
    );
    expect(await mine.service.reject(mine.senderId, proposalId)).toMatchObject(
      refusal('UnknownProposal'),
    );
    expect(await mine.service.receipt(mine.senderId, proposalId)).toMatchObject(
      refusal('UnknownProposal'),
    );
  });

  it('A10 after a reject, approve finds it closed', async () => {
    const s = await sender();
    const first = await waiting(s);
    expect(await s.service.reject(s.senderId, first.proposalId)).toMatchObject({
      ok: true,
      value: { state: 'closed' },
    });
    expect(await s.approve(first)).toMatchObject(refusal('NotWaiting'));
    expect(s.starter.calls).toEqual([]);
  });

  it('A11 sweep denies expired received, closes expired waiting, leaves permitted', async () => {
    const s = await sender();
    const done = await s.permitted(111_111n);
    const first = await waiting(s);
    const second = await s.submit(s.message(233_333n));
    const none = await s.service.sweep(s.senderId);
    expect(none).toEqual({ ok: true, value: { denied: [], closed: [] } });
    s.clock.offset = 25 * HOUR;
    const swept = await s.service.sweep(s.senderId);
    expect(swept.ok && swept.value.closed.toSorted()).toEqual(
      [first.proposalId, second.proposalId].toSorted(),
    );
    expect((await s.receiptOf(done.proposalId)).decisions.at(-1)?.state).toBe('permitted');
    expect(await s.approve(first)).toMatchObject(refusal('NotWaiting'));
  });

  it('A11 sweep denies a received request past its deadline', async () => {
    const s = await sender();
    let swept: unknown;
    s.model.respond = async () => {
      s.clock.offset = 60_000;
      swept = await s.service.sweep(s.senderId);
      return answerJson(s.aarav);
    };
    const reply = await s.submit(s.message(222_222n));
    expect(swept).toEqual({ ok: true, value: { denied: [reply.proposalId], closed: [] } });
    expect(reply).toMatchObject({ state: 'denied', claimId: null });
    const receipt = await s.receiptOf(reply.proposalId);
    expect(receipt.decisions).toHaveLength(1);
    // The late answer is dropped: nothing more is written.
    expect(receipt.attempts).toEqual([]);
    expect(receipt.decisions[0]?.rate).toBe(RATE);
  });

  it.each<[string, (claimId: string) => Promise<unknown>]>([
    ['reversed', async () => {}],
    // Settled first, so the money comes back as a refund and the claim stays `settled`.
    ['settled then refunded', (id) => ledger.applyClaimEvent(id, { type: 'reconciled' })],
  ])('A7 a waiting repeat whose source is %s is denied', async (_kind, before) => {
    const s = await sender();
    const { source, reply } = await waitingRepeat(s);
    await before(source.claimId);
    await source.ledger.moneyBack();
    expect(await s.approve(reply)).toMatchObject({
      ok: false,
      error: {
        kind: 'Denied',
        proposal: { state: 'denied', reasons: ['repeat_source_invalid'], claimId: null },
      },
    });
    expect(s.starter.calls).toEqual([]);
  });

  it('A1 an unchanged waiting repeat is approved and starts once', async () => {
    const s = await sender();
    const { reply } = await waitingRepeat(s);
    const approved = await s.approve(reply);
    expect(approved).toMatchObject({ ok: true, value: { state: 'permitted', start: 'started' } });
    expect(await s.approve(reply)).toMatchObject(refusal('NotWaiting'));
    expect(s.starter.calls).toHaveLength(1);
    expect(s.model.calls).toEqual([]);
  });

  it('A5 a new period alone, with no settings save, must be approved again', async () => {
    const s = await sender();
    // The rate is set late in the period, so it is still current in the next one.
    s.clock.offset = PERIOD_MS - HOUR;
    await s.save();
    const first = await waiting(s);
    s.clock.offset = PERIOD_MS + HOUR;
    await fund(`${s.senderId}:p1`, FUNDED);
    expect(await s.approve(first)).toMatchObject(refusal('ChangedSinceShown'));
    const { decisions } = await s.receiptOf(first.proposalId);
    expect(decisions.map((d) => [d.period, d.state, d.policyVersion])).toEqual([
      ['p0', 'awaiting_approval', 2],
      ['p1', 'awaiting_approval', 2],
    ]);
    expect(s.starter.calls).toEqual([]);
  });
});

describe('a reason that appears before approval', () => {
  it('asks again when only a new reason appeared, and starts nothing', async () => {
    const s = await sender();
    const first = await waiting(s);
    // A second member with the same first name: the message now names two people.
    await s.member(randomUUID(), 'Aarav');
    const result = await s.approve(first);
    expect(result).toMatchObject(refusal('ChangedSinceShown'));
    const { decisions } = await s.receiptOf(first.proposalId);
    expect(decisions.at(-1)).toMatchObject({ state: 'awaiting_approval', claimId: null });
    expect(decisions.at(-1)?.reasons).toContain('name_check_failed');
    expect(s.starter.calls).toHaveLength(0);
  });
});

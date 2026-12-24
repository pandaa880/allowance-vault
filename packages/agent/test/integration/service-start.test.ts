import { describe, expect, it } from 'vitest';
import { PERIOD_MS } from '../../src/domain/period.js';
import { FUNDED, RATE, useService } from '../support/service-world.js';

const MINUTE = 60_000;
const { fund, sender } = useService();

/** A permitted proposal whose first start failed. */
const unstarted = async (options = {}) => {
  const s = await sender(options);
  s.starter.reply = 'throw';
  const claim = await s.permitted(222_222n);
  expect(claim.start).toBe('failed');
  s.starter.reply = 'started';
  s.starter.calls.length = 0;
  return { s, claim };
};

const report = (value: Partial<Record<'started' | 'failed' | 'stuck', string[]>>) => ({
  ok: true,
  value: { started: [], failed: [], stuck: [], ...value },
});

describe('start and resume', () => {
  it('R1 a failed start leaves the decision permitted, and resume starts it', async () => {
    const { s, claim } = await unstarted();
    expect((await s.receiptOf(claim.proposalId)).decisions.at(-1)?.state).toBe('permitted');
    expect(await s.service.resume(s.senderId)).toEqual(report({ started: [claim.proposalId] }));
    expect(s.starter.calls.map((c) => c.claimId)).toEqual([claim.claimId]);
  });

  it('R2 a duplicate answer is success', async () => {
    const { s, claim } = await unstarted();
    s.starter.reply = 'duplicate';
    expect(await s.service.resume(s.senderId)).toEqual(report({ started: [claim.proposalId] }));
  });

  it.each(['requested', 'reserved', 'paid', 'failed', 'reversed'] as const)(
    'R3 R5 a claim the ledger shows as %s is not started again',
    async (state) => {
      const { s, claim } = await unstarted();
      await claim.ledger.open();
      if (state !== 'requested') {
        await claim.ledger.reserve();
        await claim.ledger.reserved();
      }
      if (state === 'failed') await claim.ledger.fail();
      if (state === 'paid' || state === 'reversed') await claim.ledger.pay();
      if (state === 'reversed') await claim.ledger.moneyBack();
      expect(await s.service.resume(s.senderId)).toEqual(report({}));
      expect(await s.service.startByHand(s.senderId, claim.proposalId)).toEqual({
        ok: false,
        error: { kind: 'NotStartable' },
      });
      expect(s.starter.calls).toEqual([]);
    },
  );

  it('R4 after 15 minutes it is stuck: resume leaves it, startByHand starts it', async () => {
    const { s, claim } = await unstarted();
    s.clock.offset = 15 * MINUTE;
    expect(await s.service.resume(s.senderId)).toEqual(report({ stuck: [claim.proposalId] }));
    expect(s.starter.calls).toEqual([]);
    expect(await s.service.startByHand(s.senderId, claim.proposalId)).toEqual({
      ok: true,
      value: 'started',
    });
    expect(s.starter.calls).toHaveLength(1);
  });

  it('R5 startByHand refuses a proposal that is not permitted', async () => {
    const s = await sender();
    const waiting = await s.submit(s.message(222_222n));
    expect(await s.service.startByHand(s.senderId, waiting.proposalId)).toEqual({
      ok: false,
      error: { kind: 'NotStartable' },
    });
    expect(s.starter.calls).toEqual([]);
  });

  it('R6 a later start uses the stored claim, amount, scope and rate', async () => {
    const { s, claim } = await unstarted();
    await s.save({ rate: { paisePerUsdc: '9000' }, perPayoutLimit: 1n });
    await s.service.resume(s.senderId);
    s.clock.offset = PERIOD_MS;
    await fund(`${s.senderId}:p1`, FUNDED);
    await s.service.startByHand(s.senderId, claim.proposalId);
    const stored = {
      claimId: claim.claimId,
      scope: s.scope,
      currency: 'USDC',
      amount: '222222',
      ratePaisePerUsdc: RATE,
    };
    expect(s.starter.calls).toEqual([stored, stored]);
  });

  it('R7 a stuck permitted claim still holds cap in the next gate run', async () => {
    const { s } = await unstarted({ funded: 500_000n });
    s.clock.offset = 20 * MINUTE;
    const over = await s.submit(s.message(277_779n));
    expect(over).toMatchObject({ state: 'denied', reasons: ['over_cap'] });
    expect((await s.submit(s.message(277_778n))).state).toBe('awaiting_approval');
  });

  it('R7 a claim the ledger has reserved is not subtracted twice', async () => {
    const { s, claim } = await unstarted({ funded: 500_000n });
    await claim.ledger.open();
    await claim.ledger.reserve();
    expect((await s.submit(s.message(277_778n))).state).toBe('awaiting_approval');
  });
});

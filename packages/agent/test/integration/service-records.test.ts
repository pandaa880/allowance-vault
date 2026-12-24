import { describe, expect, it } from 'vitest';
import { PERIOD_MS } from '../../src/domain/period.js';
import { RATE_TTL_MS } from '../../src/application/settings.js';
import { answerJson, RATE, useService } from '../support/service-world.js';
import { inspect } from '../support/sql.js';

const HOUR = 3_600_000;
const { pool, fund, sender } = useService();

describe('facts, settings, receipts', () => {
  it('F2 periods are 30-day steps from the first policy save, which later saves do not move', async () => {
    const s = await sender();
    const periodNow = async () => {
      const reply = await s.submit(s.message(1_000n));
      return (await s.receiptOf(reply.proposalId)).decisions[0]?.period;
    };
    s.clock.offset = PERIOD_MS - HOUR;
    await s.save();
    expect(await periodNow()).toBe('p0');
    s.clock.offset = PERIOD_MS + HOUR;
    await s.save();
    expect(await periodNow()).toBe('p1');
    s.clock.offset = 2 * PERIOD_MS + HOUR;
    await s.save();
    expect(await periodNow()).toBe('p2');
  });

  it('F3 a claim of an earlier period does not reduce this cap but still counts for duplicate', async () => {
    const s = await sender({ funded: 300_000n });
    await s.paid(200_000n);
    s.clock.offset = PERIOD_MS - HOUR;
    await s.save();
    // Never reserved, so it would be subtracted if its period were this one.
    const held = await s.submit(s.message(100_000n));
    expect(held.state).toBe('permitted');
    s.clock.offset = PERIOD_MS + HOUR;
    await s.save({ rate: 'keep' });
    await fund(`${s.senderId}:p1`, 100_000n);
    const next = await s.submit(s.message(100_000n));
    expect(next).toMatchObject({ state: 'awaiting_approval', reasons: ['duplicate'] });
  });

  it('P1 the database clock stamps a rate; a caller cannot supply the time', async () => {
    const s = await sender();
    const before = Number((await pool.query<{ now: string }>(inspect.nowMs)).rows[0]?.now);
    await s.save({ rate: { paisePerUsdc: RATE, setAt: 1 } as { paisePerUsdc: string } });
    const after = Number((await pool.query<{ now: string }>(inspect.nowMs)).rows[0]?.now);
    const stored = () =>
      s.deps.store.withSenderLock(s.senderId, async (tx) => (await tx.readSnapshot()).policy);
    const first = await stored();
    expect(first?.policy.rate?.setAt).toBeGreaterThanOrEqual(before);
    expect(first?.policy.rate?.setAt).toBeLessThanOrEqual(after);
    expect(first?.policy.rateTtlMs).toBe(RATE_TTL_MS);
    // Changing a limit keeps the rate's own time.
    await s.save({ rate: 'keep', perPayoutLimit: 5n });
    expect((await stored())?.policy.rate).toEqual(first?.policy.rate);
  });

  it('P1 the wallet route cannot be enabled, so a wallet request is never permitted', async () => {
    const s = await sender();
    // Parsed from JSON, as a later API would: the type alone does not stop it.
    const enabledRoutes: 'PARTNER'[] = JSON.parse('["WALLET"]');
    const saved = await s.service.saveSettings(s.senderId, {
      perPayoutLimit: 1_000_000n,
      perRecipientPeriodLimit: 5_000_000n,
      enabledRoutes,
      rate: 'keep',
    });
    expect(saved).toEqual({ ok: false, error: { kind: 'InvalidPolicy' } });
    const reply = await s.submit({ ...s.message(222_222n), route: 'WALLET' });
    expect(reply).toMatchObject({
      state: 'denied',
      reasons: ['route_not_available'],
      claimId: null,
      start: null,
    });
    expect(s.starter.calls).toEqual([]);
  });

  it('C1 the receipt holds the request, every attempt and every decision', async () => {
    const s = await sender();
    s.model.respond = (_input, call) => (call === 1 ? '{}' : answerJson(s.aarav));
    const first = await s.submit(s.message(222_222n));
    const approved = await s.approve(first);
    if (!approved.ok) throw new Error(approved.error.kind);
    const receipt = await s.receiptOf(first.proposalId);
    expect(receipt).toMatchObject({
      request: { kind: 'message', message: 'send Aarav money', amount: 222_222n, route: 'PARTNER' },
      attempts: [
        { attempt: 1, modelId: 'fake-1', outcome: 'invalid', response: '{}' },
        { attempt: 2, modelId: 'fake-1', outcome: 'valid', response: answerJson(s.aarav) },
      ],
      decisions: [
        { seq: 1, state: 'awaiting_approval', reasons: ['no_earlier_payout'], claimId: null },
        {
          seq: 2,
          state: 'permitted',
          period: 'p0',
          rate: RATE,
          claimId: approved.value.claimId,
          approvedDecisionId: first.decisionId,
        },
      ],
    });
    for (const decision of receipt.decisions) {
      expect(decision.policyHash).toMatch(/^[0-9a-f]{64}$/);
      expect(decision.facts).toHaveProperty('claims');
    }
  });

  it('C2 no message, name or model output leaves in an error or a start', async () => {
    const s = await sender();
    const secret = 'send Aarav the zebra money';
    s.model.respond = () => {
      throw new Error(secret);
    };
    const refusals = [
      await s.submit(s.message(222_222n, secret)),
      await s.service.propose({
        senderId: s.senderId,
        requestId: 'r',
        request: { ...s.message(1n, secret), extra: secret },
      }),
      await s.service.saveMember(s.senderId, {
        id: s.aarav,
        firstName: 'Zebra',
        aliases: [''],
        removed: false,
      }),
    ];
    expect(JSON.stringify(refusals)).not.toMatch(/zebra/i);
    s.model.respond = () => answerJson(s.aarav);
    s.starter.calls.length = 0;
    await s.permitted(222_222n);
    expect(Object.keys(s.starter.calls[0] ?? {}).toSorted()).toEqual(
      ['amount', 'claimId', 'currency', 'ratePaisePerUsdc', 'scope'].toSorted(),
    );
  });
});

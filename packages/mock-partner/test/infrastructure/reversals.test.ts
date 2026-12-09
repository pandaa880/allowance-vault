import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import {
  createMockPartner,
  generateWebhookSecret,
  verifyWebhook,
  webhookEventSchema,
  type MockPartnerConfig,
} from '../../src/index.js';
import { createPayoutId, looseRecordSchema, postReverse } from '../support/requests.js';
import { createRecordingFetch } from '../support/webhook.js';

function makeWebhookPartner(config: Partial<MockPartnerConfig> = {}) {
  const secret = generateWebhookSecret();
  const recorder = createRecordingFetch(() => new Response('{}', { status: 200 }));
  const tasks: Array<() => void | Promise<void>> = [];
  let eventCounter = 0;
  const partner = createMockPartner({
    mode: 'strong',
    admin: true,
    webhook: {
      url: 'https://receiver.test/hook',
      secret,
      fetch: recorder.fetch,
      schedule: (fn) => {
        tasks.push(fn);
      },
      newEventId: () => `evt_x_${++eventCounter}`,
    },
    ...config,
  });
  async function flush(): Promise<void> {
    while (tasks.length > 0) {
      await tasks.shift()?.();
    }
  }
  return { partner, secret, recorder, flush };
}

const createPaid = createPayoutId;

describe('reversals', () => {
  it('X1 reversing a paid payout sends one signed payout.reversed that verifyWebhook accepts', async () => {
    const { partner, secret, recorder, flush } = makeWebhookPartner();
    const id = await createPaid(partner.app, 'claim-x1');
    await flush();
    expect(recorder.requests).toHaveLength(1);

    const reversed = await partner.reversePayout(id, 'bank_return');
    expect(reversed.ok && reversed.value).toMatchObject({
      status: 'reversed',
      reversalReason: 'bank_return',
    });
    await flush();

    expect(recorder.requests).toHaveLength(2);
    const request = recorder.requests[1];
    if (!request) throw new Error('expected a reversal delivery');
    const verified = verifyWebhook(request.body, request.headers, secret);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.value.type).toBe('payout.reversed');
    expect(verified.value.data).toMatchObject({ status: 'reversed', reason: 'bank_return' });
    // Dedupe by id: the reversal has its own event id, not the paid event's.
    expect(verified.value.id).toBe('evt_x_2');
  });

  it('X1 the admin route reverses with a stored reversedAt and reason', async () => {
    let clock = 5_000;
    const { partner } = makeWebhookPartner({ now: () => clock });
    const id = await createPaid(partner.app, 'claim-x1b');
    clock = 9_000;

    const res = await postReverse(partner.app, id, { reason: 'partner_recall' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id,
      status: 'reversed',
      reversedAt: 9_000,
      reversalReason: 'partner_recall',
    });
    const byId = await partner.app.request(`/payouts/${id}`);
    expect(await byId.json()).toMatchObject({ status: 'reversed' });
    const byReference = await partner.app.request('/payouts?reference=claim-x1b');
    expect(await byReference.json()).toMatchObject({ status: 'reversed' });
  });

  it('X2 reversing twice sends one event; failed, pending and unknown are refused', async () => {
    const { partner, recorder, flush } = makeWebhookPartner();
    const id = await createPaid(partner.app, 'claim-x2');
    await partner.reversePayout(id, 'other');
    const again = await postReverse(partner.app, id, { reason: 'bank_return' });
    expect(again.status).toBe(200);
    // The first reason stands; the second call changes nothing.
    expect(await again.json()).toMatchObject({ reversalReason: 'other' });
    await flush();
    expect(recorder.requests.filter((r) => r.body.includes('payout.reversed'))).toHaveLength(1);

    for (const outcome of ['failed', 'pending'] as const) {
      const other = createMockPartner({ mode: 'strong', admin: true, outcome });
      const payoutId = await createPayoutId(other.app, `claim-x2-${outcome}`);
      const res = await postReverse(other.app, payoutId, { reason: 'other' });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: { code: 'invalid_state' } });
    }

    const unknown = await postReverse(partner.app, 'po_nope', { reason: 'other' });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: { code: 'not_found' } });
  });

  it('X2 a bad reason is a validation_error', async () => {
    const { partner } = makeWebhookPartner();
    const id = await createPaid(partner.app, 'claim-x2c');
    for (const body of [{ reason: 'because' }, {}, { reason: 'other', extra: 1 }]) {
      const res = await postReverse(partner.app, id, body);
      expect(res.status).toBe(400);
    }
  });

  it('X3 the admin route is absent unless admin is true', async () => {
    const off = createMockPartner({ mode: 'strong' });
    const id = await createPayoutId(off.app, 'claim-x3');
    const res = await postReverse(off.app, id, { reason: 'other' });
    expect(res.status).toBe(404);
    const stored = await off.store.findPayoutById(id);
    expect(stored?.status).toBe('paid');

    const on = createMockPartner({ mode: 'strong', admin: true });
    const onId = await createPayoutId(on.app, 'claim-x3');
    expect((await postReverse(on.app, onId, { reason: 'other' })).status).toBe(200);
  });
});

describe('webhook event schema', () => {
  const base = {
    id: 'evt_1',
    createdAt: 1,
    data: { payoutId: 'po_1', reference: 'c', amount: '1', currency: 'USDC' },
  };

  it('X4 a reversed event needs a reason and a paid event must not carry one', () => {
    const reversed = { ...base, type: 'payout.reversed' };
    const reversedOk = {
      ...reversed,
      data: { ...base.data, status: 'reversed', reason: 'other' },
    };
    expect(webhookEventSchema.safeParse(reversedOk).success).toBe(true);
    expect(
      webhookEventSchema.safeParse({ ...reversed, data: { ...base.data, status: 'reversed' } })
        .success,
    ).toBe(false);

    const paidOk = { ...base, type: 'payout.paid', data: { ...base.data, status: 'paid' } };
    expect(webhookEventSchema.safeParse(paidOk).success).toBe(true);
    expect(
      webhookEventSchema.safeParse({
        ...paidOk,
        data: { ...paidOk.data, reason: 'other' },
      }).success,
    ).toBe(false);
  });

  it('X4 verifyWebhook reports invalid_payload for those two shapes', async () => {
    const { partner, secret, recorder, flush } = makeWebhookPartner();
    const id = await createPaid(partner.app, 'claim-x4');
    await partner.reversePayout(id, 'other');
    await flush();
    const request = recorder.requests[1];
    if (!request) throw new Error('expected a reversal delivery');

    const { Webhook } = await import('standardwebhooks');
    const resign = (body: string): Record<string, string> => {
      const timestamp = new Date();
      return {
        'webhook-id': 'evt_x4',
        'webhook-timestamp': String(Math.floor(timestamp.getTime() / 1000)),
        'webhook-signature': new Webhook(secret).sign('evt_x4', timestamp, body),
      };
    };
    const event = z.object({ data: looseRecordSchema }).loose().parse(JSON.parse(request.body));
    const { reason: _reason, ...withoutReason } = event.data;
    const missing = JSON.stringify({ ...event, data: withoutReason });
    expect(verifyWebhook(missing, resign(missing), secret)).toEqual({
      ok: false,
      error: 'invalid_payload',
    });
    const paidWithReason = JSON.stringify({
      ...event,
      type: 'payout.paid',
      data: { ...event.data, status: 'paid' },
    });
    expect(verifyWebhook(paidWithReason, resign(paidWithReason), secret)).toEqual({
      ok: false,
      error: 'invalid_payload',
    });
  });
});

import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import {
  InvalidRequest,
  createMockPartner,
  generateWebhookSecret,
  payoutSchema,
  verifyWebhook,
  webhookEventSchema,
  type MockPartnerConfig,
} from '../../src/index.js';
import {
  createPayoutId,
  createQuoteId,
  looseRecordSchema,
  payoutBody,
  postPayout,
  postReverse,
  readAs,
} from '../support/requests.js';
import { createRecordingFetch, signWebhook, webhookHeaders } from '../support/webhook.js';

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
    expect(verified.value.data).toMatchObject({
      status: 'reversed',
      reason: 'bank_return',
      reversedAt: reversed.ok ? reversed.value.reversedAt : undefined,
    });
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

  it('X5 concurrent reversePayout calls: one wins, one event, the winner reason is stored', async () => {
    const { partner, recorder, flush } = makeWebhookPartner();
    const id = await createPaid(partner.app, 'claim-x5');
    const [a, b] = await Promise.all([
      partner.reversePayout(id, 'bank_return'),
      partner.reversePayout(id, 'partner_recall'),
    ]);
    expect(a.ok && b.ok).toBe(true);
    const stored = await partner.store.findPayoutById(id);
    expect(stored?.reversalReason).toBe('bank_return');
    expect(a.ok && a.value.reversalReason).toBe('bank_return');
    expect(b.ok && b.value.reversalReason).toBe('bank_return');
    await flush();
    expect(recorder.requests.filter((r) => r.body.includes('payout.reversed'))).toHaveLength(1);
  });

  it('X5 the store reports reversed once and already_reversed for the loser', async () => {
    const partner = createMockPartner({ mode: 'strong' });
    const id = await createPaid(partner.app, 'claim-x5s');
    const outcomes = await Promise.all([
      partner.store.reversePayout(id, 'other', 10),
      partner.store.reversePayout(id, 'bank_return', 11),
    ]);
    expect(outcomes.map((o) => o.kind)).toEqual(['reversed', 'already_reversed']);
    expect(await partner.store.reversePayout('po_nope', 'other', 1)).toEqual({ kind: 'not_found' });
  });

  it('X5 concurrent admin HTTP reverses publish one event and agree on the stored reason', async () => {
    const { partner, recorder, flush } = makeWebhookPartner();
    const id = await createPaid(partner.app, 'claim-x5h');
    const [a, b] = await Promise.all([
      postReverse(partner.app, id, { reason: 'partner_recall' }),
      postReverse(partner.app, id, { reason: 'other' }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await a.json()).toMatchObject({ reversalReason: 'partner_recall' });
    expect(await b.json()).toMatchObject({ reversalReason: 'partner_recall' });
    expect((await partner.store.findPayoutById(id))?.reversalReason).toBe('partner_recall');
    await flush();
    expect(recorder.requests.filter((r) => r.body.includes('payout.reversed'))).toHaveLength(1);
  });

  it('X2 a bad reason is a validation_error', async () => {
    const { partner } = makeWebhookPartner();
    const id = await createPaid(partner.app, 'claim-x2c');
    for (const body of [{ reason: 'because' }, {}, { reason: 'other', extra: 1 }]) {
      const res = await postReverse(partner.app, id, body);
      expect(res.status).toBe(400);
    }
  });

  it('X2 bad JSON on the admin route and a bad reason in code are refused', async () => {
    const { partner } = makeWebhookPartner();
    const id = await createPaid(partner.app, 'claim-x2j');
    const res = await partner.app.request(`/_admin/payouts/${id}/reverse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: { message: 'request body must be valid JSON' },
    });
    // @ts-expect-error: a caller outside TypeScript can pass any string.
    await expect(partner.reversePayout(id, 'because')).rejects.toThrow(InvalidRequest);
    expect((await partner.store.findPayoutById(id))?.status).toBe('paid');
  });

  it('X8 a reversed quoted payout keeps its target fields and the stored 201 still replays', async () => {
    const { partner } = makeWebhookPartner();
    const quoteId = await createQuoteId(partner.app);
    const body = payoutBody('claim-x8', { quoteId });
    const first = await postPayout(partner.app, body, 'key-x8');
    const created = await readAs(first, payoutSchema);
    await partner.reversePayout(created.id, 'bank_return');

    const byId = await partner.app.request(`/payouts/${created.id}`);
    expect(await byId.json()).toMatchObject({
      status: 'reversed',
      quoteId,
      targetAmount: '84690',
      targetCurrency: 'INR',
    });
    const replay = await postPayout(partner.app, body, 'key-x8');
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(created);
    expect(created.status).toBe('paid');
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
      data: { ...base.data, status: 'reversed', reason: 'other', reversedAt: 2 },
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

  it('X6 payout.paid with data.status failed is invalid_payload (and the mirror image)', () => {
    const secret = generateWebhookSecret();
    const data = { payoutId: 'po_1', reference: 'c', amount: '1', currency: 'USDC' };
    const timestamp = Date.now();
    for (const [type, status] of [
      ['payout.paid', 'failed'],
      ['payout.failed', 'paid'],
    ] as const) {
      const body = JSON.stringify({ id: 'evt_x6', type, createdAt: 1, data: { ...data, status } });
      const headers = webhookHeaders(
        'evt_x6',
        timestamp,
        signWebhook(secret, 'evt_x6', timestamp, body),
      );
      expect(verifyWebhook(body, headers, secret)).toEqual({ ok: false, error: 'invalid_payload' });
    }
  });

  it('X7 reversed and failed events are strict', () => {
    const secret = generateWebhookSecret();
    const timestamp = Date.now();
    const verify = (type: string, data: Record<string, unknown>) => {
      const body = JSON.stringify({
        id: 'evt_x7',
        type,
        createdAt: 1,
        data: { ...base.data, ...data },
      });
      const signature = signWebhook(secret, 'evt_x7', timestamp, body);
      return verifyWebhook(body, webhookHeaders('evt_x7', timestamp, signature), secret);
    };
    const reversed = { status: 'reversed', reason: 'other', reversedAt: 2 };
    expect(verify('payout.reversed', reversed).ok).toBe(true);
    const refused: Array<[string, Record<string, unknown>]> = [
      ['payout.reversed', { ...reversed, status: 'paid' }],
      ['payout.reversed', { ...reversed, reason: 'because' }],
      ['payout.reversed', { status: 'reversed', reason: 'other' }],
      ['payout.reversed', { ...reversed, extra: 1 }],
      ['payout.failed', { status: 'failed', reason: 'other' }],
      ['payout.failed', { status: 'failed', reversedAt: 2 }],
    ];
    for (const [type, data] of refused) {
      expect(verify(type, data)).toEqual({ ok: false, error: 'invalid_payload' });
    }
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

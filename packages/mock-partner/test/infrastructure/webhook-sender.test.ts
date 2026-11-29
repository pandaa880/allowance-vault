import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWebhookSender,
  generateWebhookSecret,
  verifyWebhook,
  WebhookConfigError,
  webhookEventSchema,
  type FetchLike,
  type WebhookSender,
} from '../../src/index.js';
import {
  createManualScheduler,
  createRecordingFetch,
  makePayout,
  type ManualScheduler,
  type RecordingFetch,
  type WebhookResponder,
} from '../support/webhook.js';

const BASE = 1_700_000_000_000;
const URL = 'https://receiver.test/webhook';
const PAID = makePayout({ id: 'po_paid_1', reference: 'claim-paid-1', status: 'paid' });

const hangingFetch: FetchLike = (_input, init) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      reject(new DOMException('attempt timed out', 'AbortError'));
    });
  });

function at<T>(items: readonly T[], index: number): T {
  const value = items[index];
  if (value === undefined) {
    throw new Error(`expected an item at index ${index}`);
  }
  return value;
}

interface SetupOptions {
  readonly responder: WebhookResponder;
  readonly secret?: string;
  readonly retryDelaysMs?: readonly number[];
  readonly maxAgeMs?: number;
  readonly attemptTimeoutMs?: number;
  readonly maxDeliveries?: number;
}

interface Setup extends RecordingFetch {
  readonly sender: WebhookSender;
  readonly scheduler: ManualScheduler;
  readonly secret: string;
}

function setup(options: SetupOptions): Setup {
  const scheduler = createManualScheduler();
  const recorder = createRecordingFetch(options.responder);
  const secret = options.secret ?? generateWebhookSecret();
  let eventCounter = 0;

  const sender = createWebhookSender({
    url: URL,
    secret,
    fetch: recorder.fetch,
    now: () => Date.now(),
    schedule: scheduler.schedule,
    newEventId: () => `evt_${++eventCounter}`,
    ...(options.retryDelaysMs !== undefined ? { retryDelaysMs: options.retryDelaysMs } : {}),
    ...(options.maxAgeMs !== undefined ? { maxAgeMs: options.maxAgeMs } : {}),
    ...(options.attemptTimeoutMs !== undefined
      ? { attemptTimeoutMs: options.attemptTimeoutMs }
      : {}),
    ...(options.maxDeliveries !== undefined ? { maxDeliveries: options.maxDeliveries } : {}),
  });

  return { sender, scheduler, secret, fetch: recorder.fetch, requests: recorder.requests };
}

const okResponse = (): Response => new Response('{}', { status: 200 });

beforeEach(() => {
  vi.useFakeTimers({ now: BASE });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('createWebhookSender', () => {
  it('D1 sends a signed payout.paid event on publish', async () => {
    const { sender, scheduler, secret, requests } = setup({ responder: okResponse });

    sender.publish(PAID);
    await scheduler.flush();

    expect(requests).toHaveLength(1);
    const request = at(requests, 0);
    expect(request.url).toBe(URL);
    expect(request.headers['webhook-id']).toBeDefined();
    expect(request.headers['webhook-timestamp']).toBeDefined();
    expect(request.headers['webhook-signature']).toBeDefined();
    expect(request.headers['content-type']).toBe('application/json');

    const verified = verifyWebhook(request.body, request.headers, secret);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.value.type).toBe('payout.paid');
    expect(verified.value.data.payoutId).toBe('po_paid_1');
  });

  it('D2 sends payout.failed for a failed payout', async () => {
    const { sender, scheduler, secret, requests } = setup({ responder: okResponse });

    sender.publish(
      makePayout({ id: 'po_failed_1', reference: 'claim-failed-1', status: 'failed' }),
    );
    await scheduler.flush();

    const request = at(requests, 0);
    const verified = verifyWebhook(request.body, request.headers, secret);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.value.type).toBe('payout.failed');
    expect(verified.value.data.status).toBe('failed');
  });

  it('D3 sends nothing for a pending payout', async () => {
    const { sender, scheduler, requests } = setup({ responder: okResponse });

    sender.publish(makePayout({ status: 'pending' }));
    await scheduler.flush();

    expect(requests).toHaveLength(0);
    expect(sender.deliveries()).toHaveLength(0);
  });

  it('D4 marks the delivery delivered after a first-attempt 2xx and schedules nothing', async () => {
    const { sender, scheduler } = setup({ responder: okResponse });

    sender.publish(PAID);
    await scheduler.flush();

    expect(sender.deliveries()).toEqual([{ eventId: 'evt_1', attempts: 1, state: 'delivered' }]);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('D5 retries after a 500, then delivers, 5 s later', async () => {
    const { sender, scheduler, requests } = setup({
      responder: (_request, attempt) =>
        attempt === 1 ? new Response('{}', { status: 500 }) : okResponse(),
    });

    sender.publish(PAID);
    await scheduler.flush();
    expect(sender.deliveries()[0]).toMatchObject({ state: 'pending', attempts: 1 });

    await scheduler.advanceBy(5_000);

    expect(requests).toHaveLength(2);
    expect(at(requests, 1).atMs - at(requests, 0).atMs).toBe(5_000);
    expect(sender.deliveries()[0]).toMatchObject({ state: 'delivered', attempts: 2 });
  });

  it('D6 retries when fetch rejects and when an attempt times out via AbortSignal', async () => {
    const rejecting = setup({
      responder: () => {
        throw new TypeError('connection refused');
      },
    });
    rejecting.sender.publish(PAID);
    await rejecting.scheduler.flush();
    expect(rejecting.sender.deliveries()[0]).toMatchObject({ state: 'pending', attempts: 1 });
    expect(rejecting.scheduler.pendingCount()).toBe(1);

    // Real timers so AbortSignal.timeout actually fires.
    vi.useRealTimers();
    const scheduler = createManualScheduler();
    const timedOut = createWebhookSender({
      url: URL,
      secret: generateWebhookSecret(),
      fetch: hangingFetch,
      now: () => Date.now(),
      schedule: scheduler.schedule,
      newEventId: () => 'evt_timeout',
      attemptTimeoutMs: 10,
    });

    timedOut.publish(PAID);
    await scheduler.flush();

    expect(timedOut.deliveries()[0]).toMatchObject({ state: 'pending', attempts: 1 });
    expect(scheduler.pendingCount()).toBe(1);
  });

  it('D7 retries a 4xx answer the same as a 5xx (receiver may be mid-deploy)', async () => {
    const { sender, scheduler, requests } = setup({
      responder: (_request, attempt) =>
        attempt === 1 ? new Response('{}', { status: 400 }) : okResponse(),
    });

    sender.publish(PAID);
    await scheduler.advanceBy(5_000);

    expect(requests).toHaveLength(2);
    expect(sender.deliveries()[0]).toMatchObject({ state: 'delivered', attempts: 2 });
  });

  it('D8 keeps webhook-id and body stable across retries while refreshing the timestamp', async () => {
    const { sender, scheduler, secret, requests } = setup({
      responder: (_request, attempt) =>
        attempt === 1 ? new Response('{}', { status: 500 }) : okResponse(),
    });

    sender.publish(PAID);
    await scheduler.advanceBy(5_000);

    const [first, second] = requests;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    if (!first || !second) return;

    expect(second.headers['webhook-id']).toBe(first.headers['webhook-id']);
    expect(second.body).toBe(first.body);
    expect(first.headers['webhook-timestamp']).toBe(String(Math.floor(first.atMs / 1000)));
    expect(second.headers['webhook-timestamp']).toBe(String(Math.floor(second.atMs / 1000)));

    for (const request of [first, second]) {
      vi.setSystemTime(request.atMs);
      expect(verifyWebhook(request.body, request.headers, secret).ok).toBe(true);
    }
  });

  it('D9 backs off and gives up at the last attempt at most 72 h after the first', async () => {
    const { sender, scheduler, requests } = setup({
      responder: () => new Response('{}', { status: 500 }),
    });

    sender.publish(PAID);
    await scheduler.advanceBy(100 * 60 * 60_000);

    const offsets = requests.map((request) => request.atMs - BASE);
    expect(offsets).toEqual([
      0, 5_000, 305_000, 2_105_000, 9_305_000, 27_305_000, 63_305_000, 99_305_000, 135_305_000,
      171_305_000, 207_305_000, 243_305_000,
    ]);
    expect(sender.deliveries()).toEqual([
      { eventId: 'evt_1', attempts: 12, state: 'exhausted', lastError: 'http 500' },
    ]);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('D10 honours custom retryDelaysMs and maxAgeMs', async () => {
    const { sender, scheduler, requests } = setup({
      responder: () => new Response('{}', { status: 500 }),
      retryDelaysMs: [1_000, 2_000],
      maxAgeMs: 5_000,
    });

    sender.publish(PAID);
    await scheduler.advanceBy(10_000);

    expect(requests.map((request) => request.atMs - BASE)).toEqual([0, 1_000, 3_000, 5_000]);
    expect(sender.deliveries()).toEqual([
      { eventId: 'evt_1', attempts: 4, state: 'exhausted', lastError: 'http 500' },
    ]);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('D11 delivers two payouts independently with different event ids', async () => {
    const { sender, scheduler, requests } = setup({
      responder: (request) => {
        const parsed = webhookEventSchema.parse(JSON.parse(request.body));
        return parsed.data.reference === 'claim-a'
          ? new Response('{}', { status: 500 })
          : okResponse();
      },
    });

    sender.publish(makePayout({ id: 'po_a', reference: 'claim-a', status: 'paid' }));
    sender.publish(makePayout({ id: 'po_b', reference: 'claim-b', status: 'paid' }));
    await scheduler.flush();

    const deliveries = sender.deliveries();
    expect(deliveries).toHaveLength(2);
    expect(deliveries[0]?.eventId).not.toBe(deliveries[1]?.eventId);
    expect(deliveries[0]).toMatchObject({ state: 'pending', attempts: 1 });
    expect(deliveries[1]).toMatchObject({ state: 'delivered', attempts: 1 });
    expect(requests).toHaveLength(2);
    expect(scheduler.pendingCount()).toBe(1);
  });

  it('D12 sends only the allowed event keys and never copies payout metadata', async () => {
    const { sender, scheduler, requests } = setup({ responder: okResponse });

    sender.publish(
      makePayout({
        id: 'po_priv',
        reference: 'claim-priv',
        status: 'paid',
        metadata: {
          claimId: 'claim-priv',
          name: 'Asha Verma',
          phone: '+919876543210',
          bankReference: 'HDFC-REF-9931',
        },
      }),
    );
    await scheduler.flush();

    const request = at(requests, 0);
    const parsed = webhookEventSchema.parse(JSON.parse(request.body));
    expect(Object.keys(parsed).toSorted()).toEqual(['createdAt', 'data', 'id', 'type']);
    expect(Object.keys(parsed.data).toSorted()).toEqual([
      'amount',
      'currency',
      'payoutId',
      'reference',
      'status',
    ]);
    expect(request.body).not.toContain('Asha Verma');
    expect(request.body).not.toContain('+919876543210');
    expect(request.body).not.toContain('HDFC-REF-9931');
    expect(request.body).not.toContain('metadata');
  });

  it('D13 never leaks the secret through bodies, deliveries, errors or console', async () => {
    const consoleMethods = ['log', 'info', 'warn', 'error', 'debug'] as const;
    const spies = consoleMethods.map((method) => vi.spyOn(console, method));
    // One delivery per failure mode: http, timeout and network.
    const { sender, scheduler, secret, requests } = setup({
      responder: (request) => {
        const { reference } = webhookEventSchema.parse(JSON.parse(request.body)).data;
        if (reference === 'claim-timeout') {
          throw new DOMException('aborted', 'AbortError');
        }
        if (reference === 'claim-network') {
          throw new TypeError('connect ECONNREFUSED https://user:pass@receiver.test');
        }
        return new Response('{}', { status: 500 });
      },
    });

    for (const [id, reference] of [
      ['po_http', 'claim-http'],
      ['po_timeout', 'claim-timeout'],
      ['po_network', 'claim-network'],
    ] as const) {
      expect(() => sender.publish(makePayout({ id, reference, status: 'paid' }))).not.toThrow();
    }
    await scheduler.advanceBy(100 * 60 * 60_000);

    expect(secret.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request.url).not.toContain(secret);
      expect(request.body).not.toContain(secret);
      expect(Object.values(request.headers).join(' ')).not.toContain(secret);
    }
    const deliveries = sender.deliveries();
    expect(deliveries.map((delivery) => delivery.lastError)).toEqual([
      'http 500',
      'timeout',
      'network: TypeError',
    ]);
    expect(JSON.stringify(deliveries)).not.toContain(secret);
    for (const spy of spies) {
      for (const call of spy.mock.calls) {
        expect(JSON.stringify(call)).not.toContain(secret);
      }
    }
  });

  it('D14 records a failure reason on a 500 and clears it after a later 2xx', async () => {
    const { sender, scheduler } = setup({
      responder: (_request, attempt) =>
        attempt === 1 ? new Response('{}', { status: 500 }) : okResponse(),
    });

    sender.publish(PAID);
    await scheduler.flush();

    expect(at(sender.deliveries(), 0).lastError).toBe('http 500');

    await scheduler.advanceBy(5_000);

    const delivery = at(sender.deliveries(), 0);
    expect(delivery).toMatchObject({ state: 'delivered', attempts: 2 });
    expect('lastError' in delivery).toBe(false);
  });

  it('D15 records only the error name, never the message, when fetch rejects', async () => {
    const { sender, scheduler } = setup({
      responder: () => {
        throw new TypeError('connect ECONNREFUSED https://user:pass@receiver.test');
      },
    });

    sender.publish(PAID);
    await scheduler.flush();

    const delivery = at(sender.deliveries(), 0);
    expect(delivery.lastError).toBe('network: TypeError');
    const recorded = delivery.lastError ?? '';
    expect(recorded).not.toContain('ECONNREFUSED');
    expect(recorded).not.toContain('receiver.test');
  });

  it('D16 records a timeout when the attempt passes attemptTimeoutMs', async () => {
    // Real timers so AbortSignal.timeout actually fires (same setup as D6).
    vi.useRealTimers();
    const scheduler = createManualScheduler();
    const sender = createWebhookSender({
      url: URL,
      secret: generateWebhookSecret(),
      fetch: hangingFetch,
      now: () => Date.now(),
      schedule: scheduler.schedule,
      newEventId: () => 'evt_timeout',
      attemptTimeoutMs: 10,
    });

    sender.publish(PAID);
    await scheduler.flush();

    expect(at(sender.deliveries(), 0).lastError).toBe('timeout');
  });

  it('D17 keeps the default cap of 500 deliveries, dropping the oldest', async () => {
    const { sender, scheduler } = setup({ responder: okResponse });

    for (let i = 0; i < 501; i += 1) {
      sender.publish(makePayout({ id: `po_${i}`, reference: `claim-${i}`, status: 'paid' }));
    }
    await scheduler.flush();

    const deliveries = sender.deliveries();
    expect(deliveries).toHaveLength(500);
    expect(at(deliveries, 0).eventId).toBe('evt_2');
    expect(at(deliveries, 499).eventId).toBe('evt_501');
  });

  it('D18 keeps only the newest maxDeliveries once older ones are finished', async () => {
    const { sender, scheduler } = setup({ responder: okResponse, maxDeliveries: 2 });

    for (let i = 0; i < 3; i += 1) {
      sender.publish(makePayout({ id: `po_${i}`, reference: `claim-${i}`, status: 'paid' }));
    }
    await scheduler.flush();

    expect(sender.deliveries().map((delivery) => delivery.eventId)).toEqual(['evt_2', 'evt_3']);
  });

  it('D19 never evicts a pending delivery, then trims to the newest once they finish', async () => {
    let failing = true;
    const { sender, scheduler } = setup({
      responder: () => (failing ? new Response('{}', { status: 500 }) : okResponse()),
      maxDeliveries: 2,
    });

    for (let i = 0; i < 3; i += 1) {
      sender.publish(makePayout({ id: `po_${i}`, reference: `claim-${i}`, status: 'paid' }));
      await scheduler.flush();
    }

    const pending = sender.deliveries();
    expect(pending.map((delivery) => delivery.eventId)).toEqual(['evt_1', 'evt_2', 'evt_3']);
    expect(pending.every((delivery) => delivery.state === 'pending')).toBe(true);

    failing = false;
    await scheduler.advanceBy(5_000);

    expect(sender.deliveries().map((delivery) => delivery.eventId)).toEqual(['evt_2', 'evt_3']);
  });

  it('D20 rejects a maxDeliveries that is not a positive safe integer', () => {
    for (const maxDeliveries of [0, -1, 1.5, Number.NaN]) {
      expect(() =>
        createWebhookSender({ url: URL, secret: generateWebhookSecret(), maxDeliveries }),
      ).toThrow(WebhookConfigError);
    }
  });
});

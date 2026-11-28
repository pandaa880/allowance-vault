import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createMockPartner,
  generateWebhookSecret,
  payoutSchema,
  webhookEventSchema,
  type WebhookSenderConfig,
} from '../../src/index.js';
import { startTestPartner, type StartedTestPartner } from '../support/http-server.js';
import {
  createRecordingFetch,
  type WebhookRequest,
  type WebhookResponder,
} from '../support/webhook.js';

let runningServer: StartedTestPartner | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  if (runningServer) {
    const server = runningServer;
    runningServer = undefined;
    await server.close();
  }
});

const okResponse = (): Response => new Response('{}', { status: 200 });

function firstRequest(requests: readonly WebhookRequest[]): WebhookRequest {
  const request = requests[0];
  if (!request) {
    throw new Error('expected a webhook request');
  }
  return request;
}

function parseEvent(request: WebhookRequest): ReturnType<typeof webhookEventSchema.parse> {
  return webhookEventSchema.parse(JSON.parse(request.body));
}

function makeBody(reference: string): string {
  return JSON.stringify({
    amount: '75000',
    currency: 'INR',
    reference,
    metadata: { claimId: reference },
  });
}

function postPayout(
  app: ReturnType<typeof createMockPartner>['app'],
  reference: string,
  idempotencyKey: string,
): Response | Promise<Response> {
  return app.request('/payouts', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'Idempotency-Key': idempotencyKey },
    body: makeBody(reference),
  });
}

interface ScheduledTask {
  readonly at: number;
  readonly seq: number;
  readonly fn: () => void | Promise<void>;
}

interface WebhookSetup {
  readonly recorder: ReturnType<typeof createRecordingFetch>;
  readonly scheduled: number[];
  readonly config: WebhookSenderConfig;
  /** Runs every task already due at the current clock. */
  flush(): Promise<void>;
  /** Resolves when the sender schedules its first attempt. */
  whenScheduled(): Promise<void>;
}

function createWebhookSetup(responder: WebhookResponder = okResponse): WebhookSetup {
  const recorder = createRecordingFetch(responder);
  const scheduled: number[] = [];
  const tasks: ScheduledTask[] = [];
  let seq = 0;
  let counter = 0;
  let markScheduled: (() => void) | undefined;
  const firstScheduled = new Promise<void>((resolve) => {
    markScheduled = resolve;
  });

  const config: WebhookSenderConfig = {
    url: 'https://receiver.test/hook',
    secret: generateWebhookSecret(),
    fetch: recorder.fetch,
    now: () => Date.now(),
    schedule: (fn, ms) => {
      scheduled.push(ms);
      tasks.push({ at: Date.now() + ms, seq: seq++, fn });
      markScheduled?.();
      markScheduled = undefined;
    },
    newEventId: () => `evt_w_${++counter}`,
  };

  async function flush(): Promise<void> {
    for (;;) {
      const task = tasks
        .toSorted((a, b) => a.at - b.at || a.seq - b.seq)
        .find((candidate) => candidate.at <= Date.now());
      if (!task) {
        return;
      }
      tasks.splice(tasks.indexOf(task), 1);
      await task.fn();
    }
  }

  return { recorder, scheduled, config, flush, whenScheduled: () => firstScheduled };
}

describe('mock partner webhook wiring', () => {
  it('W1 strong mode paid payout produces exactly one delivery for that payout id', async () => {
    const webhook = createWebhookSetup();
    const partner = createMockPartner({
      mode: 'strong',
      outcome: 'paid',
      webhook: webhook.config,
    });

    const res = await postPayout(partner.app, 'claim-w1', 'key-w1');
    expect(res.status).toBe(201);
    const created = payoutSchema.parse(await res.json());
    await webhook.flush();

    expect(webhook.recorder.requests).toHaveLength(1);
    // Only the first attempt is scheduled (delay 0); no retry.
    expect(webhook.scheduled).toEqual([0]);
    const event = parseEvent(firstRequest(webhook.recorder.requests));
    expect(event.type).toBe('payout.paid');
    expect(event.data.payoutId).toBe(created.id);
  });

  it('W2 replaying the same Idempotency-Key and body produces one delivery', async () => {
    const webhook = createWebhookSetup();
    const partner = createMockPartner({
      mode: 'strong',
      outcome: 'paid',
      webhook: webhook.config,
    });

    const first = await postPayout(partner.app, 'claim-w2', 'key-w2');
    const replay = await postPayout(partner.app, 'claim-w2', 'key-w2');
    await webhook.flush();

    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(webhook.recorder.requests).toHaveLength(1);
    expect(await partner.store.listPayoutsByReference('claim-w2')).toHaveLength(1);
  });

  it('W3 weak mode with forgot reference double-pays and shows two distinct events', async () => {
    const webhook = createWebhookSetup();
    const partner = createMockPartner({ mode: 'weak', outcome: 'paid', webhook: webhook.config });

    const first = await postPayout(partner.app, 'claim-w3', 'key-w3-a');
    await partner.forgetReference('claim-w3');
    const second = await postPayout(partner.app, 'claim-w3', 'key-w3-b');
    await webhook.flush();

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(await partner.store.listPayoutsByReference('claim-w3')).toHaveLength(2);
    expect(webhook.recorder.requests).toHaveLength(2);

    const eventIds = webhook.recorder.requests.map((request) => parseEvent(request).id);
    expect(new Set(eventIds).size).toBe(2);
  });

  it('W4 a failed outcome produces one payout.failed delivery', async () => {
    const webhook = createWebhookSetup();
    const partner = createMockPartner({
      mode: 'strong',
      outcome: 'failed',
      webhook: webhook.config,
    });

    const res = await postPayout(partner.app, 'claim-w4', 'key-w4');
    expect(res.status).toBe(201);
    await webhook.flush();

    expect(webhook.recorder.requests).toHaveLength(1);
    const event = parseEvent(firstRequest(webhook.recorder.requests));
    expect(event.type).toBe('payout.failed');
    expect(event.data.status).toBe('failed');
  });

  it('W5 a pending outcome produces no delivery', async () => {
    const webhook = createWebhookSetup();
    const partner = createMockPartner({
      mode: 'strong',
      outcome: 'pending',
      webhook: webhook.config,
    });

    const res = await postPayout(partner.app, 'claim-w5', 'key-w5');
    expect(res.status).toBe(201);
    await webhook.flush();

    expect(webhook.recorder.requests).toHaveLength(0);
    expect(webhook.scheduled).toHaveLength(0);
  });

  it('W6 no webhook configured leaves the server behaviour unchanged and calls no fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const partner = createMockPartner({ mode: 'strong', outcome: 'paid' });

    const res = await postPayout(partner.app, 'claim-w6', 'key-w6');
    expect(res.status).toBe(201);
    const created = payoutSchema.parse(await res.json());
    expect(created.reference).toBe('claim-w6');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('W7 debit-then-timeout still saves the payout and delivers the event', async () => {
    const dropWebhook = createWebhookSetup();
    const dropServer = await startTestPartner({
      mode: 'strong',
      outcome: 'paid',
      timeout: 'drop',
      webhook: dropWebhook.config,
    });
    runningServer = dropServer;

    await expect(
      fetch(`${dropServer.baseUrl}/payouts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': 'key-w7-drop' },
        body: makeBody('claim-w7-drop'),
      }),
    ).rejects.toThrow(/fetch failed/);

    await dropWebhook.flush();
    expect(dropWebhook.recorder.requests).toHaveLength(1);
    expect(await dropServer.partner.store.listPayoutsByReference('claim-w7-drop')).toHaveLength(1);
    await dropServer.close();
    runningServer = undefined;

    let markDelivered: (() => void) | undefined;
    const delivered = new Promise<void>((resolve) => {
      markDelivered = resolve;
    });
    const hangWebhook = createWebhookSetup(() => {
      markDelivered?.();
      return okResponse();
    });
    const hangServer = await startTestPartner({
      mode: 'strong',
      outcome: 'paid',
      timeout: 'hang',
      webhook: hangWebhook.config,
    });
    runningServer = hangServer;

    const controller = new AbortController();
    const requestOutcome = fetch(`${hangServer.baseUrl}/payouts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': 'key-w7-hang' },
      body: makeBody('claim-w7-hang'),
      signal: controller.signal,
    }).then(
      () => new Error('expected the hung request to abort'),
      (error: unknown) => error,
    );

    await hangWebhook.whenScheduled();
    await hangWebhook.flush();
    await delivered;
    controller.abort();
    const error = await requestOutcome;
    expect(error).toMatchObject({ name: 'AbortError' });

    expect(hangWebhook.recorder.requests).toHaveLength(1);
    expect(await hangServer.partner.store.listPayoutsByReference('claim-w7-hang')).toHaveLength(1);
  });
});

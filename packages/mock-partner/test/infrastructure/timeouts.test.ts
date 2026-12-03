import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryPayoutStore } from '../../src/index.js';
import { startTestPartner, type StartedTestPartner } from '../support/http-server.js';

let runningServer: StartedTestPartner | undefined;
const activeControllers = new Set<AbortController>();

afterEach(async () => {
  for (const controller of activeControllers) {
    controller.abort();
  }
  activeControllers.clear();

  if (runningServer) {
    const server = runningServer;
    runningServer = undefined;
    await server.close();
  }
});

function makeBody(reference: string): string {
  return JSON.stringify({
    amount: '75000',
    currency: 'INR',
    reference,
    metadata: { claimId: reference },
  });
}

function createSignalingStore(): {
  readonly store: InMemoryPayoutStore;
  waitForCompleted(key: string): Promise<void>;
} {
  const waiters = new Map<string, () => void>();
  const completed = new Set<string>();
  const store = new InMemoryPayoutStore();
  const originalComplete = store.completeIdempotencyKey.bind(store);
  store.completeIdempotencyKey = async (key, startedAt, responseStatus, responseBody) => {
    await originalComplete(key, startedAt, responseStatus, responseBody);
    completed.add(key);
    waiters.get(key)?.();
    waiters.delete(key);
  };
  return {
    store,
    waitForCompleted(key: string): Promise<void> {
      if (completed.has(key)) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        waiters.set(key, resolve);
      });
    },
  };
}

async function postHungAndAbort(options: {
  readonly baseUrl: string;
  readonly reference: string;
  readonly idempotencyKey: string;
  readonly faultHeader?: string;
  readonly waitUntilReady: () => Promise<void>;
}): Promise<unknown> {
  const controller = new AbortController();
  activeControllers.add(controller);

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'Idempotency-Key': options.idempotencyKey,
  };
  if (options.faultHeader !== undefined) {
    headers['X-Mock-Fault'] = options.faultHeader;
  }

  const requestError = fetch(`${options.baseUrl}/payouts`, {
    method: 'POST',
    headers,
    body: makeBody(options.reference),
    signal: controller.signal,
  }).then(
    () => new Error('expected hung request to abort instead of resolving'),
    (error: unknown) => error,
  );

  await options.waitUntilReady();
  controller.abort();
  return requestError;
}

describe('Mock partner — debit-then-timeout faults', () => {
  it('drop via config records the payout and destroys the connection with no response', async () => {
    runningServer = await startTestPartner({ mode: 'strong', timeout: 'drop' });

    await expect(
      fetch(`${runningServer.baseUrl}/payouts`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': 'key-drop-cfg',
        },
        body: makeBody('claim-drop-cfg'),
      }),
    ).rejects.toThrow(/fetch failed/);

    const byRefRes = await fetch(`${runningServer.baseUrl}/payouts?reference=claim-drop-cfg`);
    expect(byRefRes.status).toBe(200);
    const payout = await byRefRes.json();
    expect(payout.reference).toBe('claim-drop-cfg');

    const byIdRes = await fetch(`${runningServer.baseUrl}/payouts/${payout.id}`);
    expect(byIdRes.status).toBe(200);
    expect(await byIdRes.json()).toEqual(payout);
  });

  it('hang via config records the payout and never sends a response', async () => {
    const signaling = createSignalingStore();
    runningServer = await startTestPartner({
      mode: 'strong',
      timeout: 'hang',
      store: signaling.store,
    });

    const abortedError = await postHungAndAbort({
      baseUrl: runningServer.baseUrl,
      reference: 'claim-hang-cfg',
      idempotencyKey: 'key-hang-cfg',
      waitUntilReady: () => signaling.waitForCompleted('key-hang-cfg'),
    });
    expect(abortedError).toBeInstanceOf(Error);
    expect(abortedError).toMatchObject({ name: 'AbortError' });

    const byRefRes = await fetch(`${runningServer.baseUrl}/payouts?reference=claim-hang-cfg`);
    expect(byRefRes.status).toBe(200);
    const payout = await byRefRes.json();
    expect(payout.reference).toBe('claim-hang-cfg');

    const byIdRes = await fetch(`${runningServer.baseUrl}/payouts/${payout.id}`);
    expect(byIdRes.status).toBe(200);
  });

  it('strong mode: drop and hang via X-Mock-Fault record once and replay the original payout on retry', async () => {
    const signaling = createSignalingStore();
    runningServer = await startTestPartner({
      mode: 'strong',
      timeout: 'none',
      store: signaling.store,
    });

    await expect(
      fetch(`${runningServer.baseUrl}/payouts`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': 'key-drop-hdr',
          'X-Mock-Fault': 'drop',
        },
        body: makeBody('claim-drop-hdr'),
      }),
    ).rejects.toThrow(/fetch failed/);

    const dropCheck = await fetch(`${runningServer.baseUrl}/payouts?reference=claim-drop-hdr`);
    expect(dropCheck.status).toBe(200);
    const droppedPayout = await dropCheck.json();

    const dropRetryRes = await fetch(`${runningServer.baseUrl}/payouts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'Idempotency-Key': 'key-drop-hdr',
      },
      body: makeBody('claim-drop-hdr'),
    });
    expect(dropRetryRes.status).toBe(201);
    expect(await dropRetryRes.json()).toEqual(droppedPayout);
    expect(await runningServer.partner.store.listPayoutsByReference('claim-drop-hdr')).toHaveLength(
      1,
    );

    const abortedError = await postHungAndAbort({
      baseUrl: runningServer.baseUrl,
      reference: 'claim-hang-hdr',
      idempotencyKey: 'key-hang-hdr',
      faultHeader: 'hang',
      waitUntilReady: () => signaling.waitForCompleted('key-hang-hdr'),
    });
    expect(abortedError).toBeInstanceOf(Error);
    expect(abortedError).toMatchObject({ name: 'AbortError' });

    const hangCheck = await fetch(`${runningServer.baseUrl}/payouts?reference=claim-hang-hdr`);
    expect(hangCheck.status).toBe(200);
    const hungPayout = await hangCheck.json();

    const hangRetryRes = await fetch(`${runningServer.baseUrl}/payouts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'Idempotency-Key': 'key-hang-hdr',
      },
      body: makeBody('claim-hang-hdr'),
    });
    expect(hangRetryRes.status).toBe(201);
    expect(await hangRetryRes.json()).toEqual(hungPayout);
    expect(await runningServer.partner.store.listPayoutsByReference('claim-hang-hdr')).toHaveLength(
      1,
    );
  });

  it('strong mode: a replay after a config drop answers normally with the same payout', async () => {
    runningServer = await startTestPartner({ mode: 'strong', timeout: 'drop' });

    await expect(
      fetch(`${runningServer.baseUrl}/payouts`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': 'key-drop-replay',
        },
        body: makeBody('claim-drop-replay'),
      }),
    ).rejects.toThrow(/fetch failed/);

    const retryRes = await fetch(`${runningServer.baseUrl}/payouts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'Idempotency-Key': 'key-drop-replay',
      },
      body: makeBody('claim-drop-replay'),
    });
    expect(retryRes.status).toBe(201);
    const replayed = await retryRes.json();

    const stored =
      await runningServer.partner.store.findLatestPayoutByReference('claim-drop-replay');
    expect(stored?.id).toBe(replayed.id);
    expect(
      await runningServer.partner.store.listPayoutsByReference('claim-drop-replay'),
    ).toHaveLength(1);
  });

  it('strong mode: a replay after a config hang answers normally with the same payout', async () => {
    const signaling = createSignalingStore();
    runningServer = await startTestPartner({
      mode: 'strong',
      timeout: 'hang',
      store: signaling.store,
    });

    const abortedError = await postHungAndAbort({
      baseUrl: runningServer.baseUrl,
      reference: 'claim-hang-replay',
      idempotencyKey: 'key-hang-replay',
      waitUntilReady: () => signaling.waitForCompleted('key-hang-replay'),
    });
    expect(abortedError).toMatchObject({ name: 'AbortError' });

    const retryRes = await fetch(`${runningServer.baseUrl}/payouts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'Idempotency-Key': 'key-hang-replay',
      },
      body: makeBody('claim-hang-replay'),
    });
    expect(retryRes.status).toBe(201);
    const replayed = await retryRes.json();

    const stored =
      await runningServer.partner.store.findLatestPayoutByReference('claim-hang-replay');
    expect(stored?.id).toBe(replayed.id);
    expect(
      await runningServer.partner.store.listPayoutsByReference('claim-hang-replay'),
    ).toHaveLength(1);
  });

  it('weak mode: a dedupe hit after a config drop answers 200 normally with the same payout', async () => {
    runningServer = await startTestPartner({ mode: 'weak', timeout: 'drop' });

    await expect(
      fetch(`${runningServer.baseUrl}/payouts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: makeBody('claim-weak-drop-replay'),
      }),
    ).rejects.toThrow(/fetch failed/);

    const retryRes = await fetch(`${runningServer.baseUrl}/payouts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: makeBody('claim-weak-drop-replay'),
    });
    expect(retryRes.status).toBe(200);
    const replayed = await retryRes.json();

    const stored =
      await runningServer.partner.store.findLatestPayoutByReference('claim-weak-drop-replay');
    expect(stored?.id).toBe(replayed.id);
    expect(
      await runningServer.partner.store.listPayoutsByReference('claim-weak-drop-replay'),
    ).toHaveLength(1);
  });

  it('returns 400 validation_error for an invalid X-Mock-Fault header value', async () => {
    runningServer = await startTestPartner({ mode: 'strong' });

    const res = await fetch(`${runningServer.baseUrl}/payouts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'Idempotency-Key': 'key-bad-fault',
        'X-Mock-Fault': 'slow',
      },
      body: makeBody('claim-bad-fault'),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: { code: 'validation_error' },
    });
  });

  it('X-Mock-Fault header overrides config.timeout', async () => {
    runningServer = await startTestPartner({ mode: 'strong', timeout: 'drop' });

    const okRes = await fetch(`${runningServer.baseUrl}/payouts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'Idempotency-Key': 'key-override-none',
        'X-Mock-Fault': 'none',
      },
      body: makeBody('claim-override-none'),
    });
    expect(okRes.status).toBe(201);
    const created = await okRes.json();
    expect(created.reference).toBe('claim-override-none');
  });

  it('subjects dropped payouts to weak-mode enquiryNotFoundDelayMs', async () => {
    let nowMs = 10_000;
    runningServer = await startTestPartner({
      mode: 'weak',
      timeout: 'drop',
      now: () => nowMs,
      enquiryNotFoundDelayMs: 30_000,
    });

    await expect(
      fetch(`${runningServer.baseUrl}/payouts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: makeBody('claim-weak-drop'),
      }),
    ).rejects.toThrow(/fetch failed/);

    const hiddenRes = await fetch(`${runningServer.baseUrl}/payouts?reference=claim-weak-drop`);
    expect(hiddenRes.status).toBe(404);

    nowMs += 30_000;
    const visibleRes = await fetch(`${runningServer.baseUrl}/payouts?reference=claim-weak-drop`);
    expect(visibleRes.status).toBe(200);
  });
});

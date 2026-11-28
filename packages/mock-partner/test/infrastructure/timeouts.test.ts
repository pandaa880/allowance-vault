import { afterEach, describe, expect, it } from 'vitest';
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
    runningServer = await startTestPartner({ mode: 'strong', timeout: 'hang' });

    const controller = new AbortController();
    activeControllers.add(controller);

    const requestPromise = fetch(`${runningServer.baseUrl}/payouts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'Idempotency-Key': 'key-hang-cfg',
      },
      body: makeBody('claim-hang-cfg'),
      signal: controller.signal,
    });

    // Wait briefly until the payout has been recorded in the store before aborting the hung fetch.
    await new Promise<void>((resolve) => {
      const check = (): void => {
        void runningServer?.partner.store.listPayoutsByReference('claim-hang-cfg').then((items) => {
          if (items.length > 0) {
            resolve();
            return;
          }
          setTimeout(check, 5);
        });
      };
      check();
    });

    controller.abort();
    await expect(requestPromise).rejects.toThrow(/abort/i);

    const byRefRes = await fetch(`${runningServer.baseUrl}/payouts?reference=claim-hang-cfg`);
    expect(byRefRes.status).toBe(200);
    const payout = await byRefRes.json();
    expect(payout.reference).toBe('claim-hang-cfg');

    const byIdRes = await fetch(`${runningServer.baseUrl}/payouts/${payout.id}`);
    expect(byIdRes.status).toBe(200);
  });

  it('drop and hang via X-Mock-Fault header record the payout and give no response', async () => {
    runningServer = await startTestPartner({ mode: 'strong', timeout: 'none' });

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

    const controller = new AbortController();
    activeControllers.add(controller);
    const hangPromise = fetch(`${runningServer.baseUrl}/payouts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'Idempotency-Key': 'key-hang-hdr',
        'X-Mock-Fault': 'hang',
      },
      body: makeBody('claim-hang-hdr'),
      signal: controller.signal,
    });

    await new Promise<void>((resolve) => {
      const check = (): void => {
        void runningServer?.partner.store.listPayoutsByReference('claim-hang-hdr').then((items) => {
          if (items.length > 0) {
            resolve();
            return;
          }
          setTimeout(check, 5);
        });
      };
      check();
    });

    controller.abort();
    await expect(hangPromise).rejects.toThrow(/abort/i);

    const hangCheck = await fetch(`${runningServer.baseUrl}/payouts?reference=claim-hang-hdr`);
    expect(hangCheck.status).toBe(200);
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

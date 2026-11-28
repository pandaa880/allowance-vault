import { describe, expect, it } from 'vitest';
import { createMockPartner } from '../../src/index.js';

function postPayout(
  app: ReturnType<typeof createMockPartner>['app'],
  reference: string,
  idempotencyKey?: string,
): Response | Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (idempotencyKey !== undefined) {
    headers['Idempotency-Key'] = idempotencyKey;
  }
  return app.request('/payouts', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      amount: '25000',
      currency: 'INR',
      reference,
      metadata: { claimId: reference },
    }),
  });
}

describe('Mock partner — weak mode (bank-style)', () => {
  it('ignores Idempotency-Key (reused key with different reference creates separate payouts; oversized key accepted)', async () => {
    const partner = createMockPartner({ mode: 'weak' });
    const oversizedKey = 'k'.repeat(300);

    const firstRes = await postPayout(partner.app, 'claim-a', oversizedKey);
    expect(firstRes.status).toBe(201);
    const firstPayout = await firstRes.json();

    const secondRes = await postPayout(partner.app, 'claim-b', oversizedKey);
    expect(secondRes.status).toBe(201);
    const secondPayout = await secondRes.json();

    expect(secondPayout.id).not.toBe(firstPayout.id);
    expect(await partner.store.listPayoutsByReference('claim-a')).toHaveLength(1);
    expect(await partner.store.listPayoutsByReference('claim-b')).toHaveLength(1);
  });

  it('dedupes by reference across different Idempotency-Keys', async () => {
    const partner = createMockPartner({ mode: 'weak' });

    const firstRes = await postPayout(partner.app, 'claim-dedupe', 'key-1');
    expect(firstRes.status).toBe(201);
    const firstPayout = await firstRes.json();

    const secondRes = await postPayout(partner.app, 'claim-dedupe', 'key-2');
    expect(secondRes.status).toBe(200);
    expect(await secondRes.json()).toEqual(firstPayout);
    expect(await partner.store.listPayoutsByReference('claim-dedupe')).toHaveLength(1);
  });

  it('returns 404 not_found during enquiryNotFoundDelayMs and returns the payout after clock advances', async () => {
    let nowMs = 5_000_000;
    const partner = createMockPartner({
      mode: 'weak',
      now: () => nowMs,
      enquiryNotFoundDelayMs: 60_000,
    });

    const createRes = await postPayout(partner.app, 'claim-delayed');
    expect(createRes.status).toBe(201);
    const created = await createRes.json();

    // Immediately accessible by id, but enquiry by reference is hidden during the delay.
    const byIdRes = await partner.app.request(`/payouts/${created.id}`);
    expect(byIdRes.status).toBe(200);

    const duringDelayRes = await partner.app.request('/payouts?reference=claim-delayed');
    expect(duringDelayRes.status).toBe(404);
    expect(await duringDelayRes.json()).toMatchObject({
      error: { code: 'not_found' },
    });

    nowMs += 59_999;
    const justBeforeRes = await partner.app.request('/payouts?reference=claim-delayed');
    expect(justBeforeRes.status).toBe(404);

    nowMs += 1;
    const afterDelayRes = await partner.app.request('/payouts?reference=claim-delayed');
    expect(afterDelayRes.status).toBe(200);
    expect(await afterDelayRes.json()).toEqual(created);
  });

  it('produces two payouts for one reference when retry runs after forgetReference', async () => {
    const partner = createMockPartner({ mode: 'weak' });

    const firstRes = await postPayout(partner.app, 'claim-forget', 'key-1');
    expect(firstRes.status).toBe(201);
    const firstPayout = await firstRes.json();

    await partner.forgetReference('claim-forget');

    const secondRes = await postPayout(partner.app, 'claim-forget', 'key-2');
    expect(secondRes.status).toBe(201);
    const secondPayout = await secondRes.json();

    expect(secondPayout.id).not.toBe(firstPayout.id);

    const allForRef = await partner.store.listPayoutsByReference('claim-forget');
    expect(allForRef).toHaveLength(2);

    const checkFirst = await partner.app.request(`/payouts/${firstPayout.id}`);
    const checkSecond = await partner.app.request(`/payouts/${secondPayout.id}`);
    expect(checkFirst.status).toBe(200);
    expect(checkSecond.status).toBe(200);
  });

  it('can create two payouts when concurrent POSTs share the same reference (intended dedupe race)', async () => {
    let calls = 0;
    let markFirstInExecute: (() => void) | undefined;
    let releaseFirst: (() => void) | undefined;
    const firstInExecute = new Promise<void>((resolve) => {
      markFirstInExecute = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const partner = createMockPartner({
      mode: 'weak',
      onExecute: async () => {
        calls += 1;
        if (calls === 1) {
          markFirstInExecute?.();
          await gate;
          return;
        }
        releaseFirst?.();
      },
    });

    const firstPromise = postPayout(partner.app, 'claim-race', 'key-race-1');
    await firstInExecute;

    const secondPromise = postPayout(partner.app, 'claim-race', 'key-race-2');
    const [firstRes, secondRes] = await Promise.all([firstPromise, secondPromise]);

    expect(firstRes.status).toBe(201);
    expect(secondRes.status).toBe(201);
    const firstPayout = await firstRes.json();
    const secondPayout = await secondRes.json();
    expect(secondPayout.id).not.toBe(firstPayout.id);
    expect(await partner.store.listPayoutsByReference('claim-race')).toHaveLength(2);
  });
});

import { describe, expect, it } from 'vitest';
import {
  createMockPartner,
  createPayoutService,
  DEFAULT_KEY_TTL_MS,
  InMemoryPayoutStore,
  MAX_IDEMPOTENCY_KEY_LENGTH,
} from '../../src/index.js';

function makePayload(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    amount: '10000',
    currency: 'INR',
    reference: 'claim-1',
    metadata: { claimId: 'claim-1' },
    ...overrides,
  };
}

function postPayout(
  app: ReturnType<typeof createMockPartner>['app'],
  body: unknown,
  idempotencyKey?: string,
): Response | Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (idempotencyKey !== undefined) {
    headers['Idempotency-Key'] = idempotencyKey;
  }
  return app.request('/payouts', {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('Mock partner — strong mode (Stripe v1 semantics)', () => {
  it('creates a payout with configured outcome and exposes it via GET by id and reference', async () => {
    const partner = createMockPartner({
      mode: 'strong',
      now: () => 1_700_000_000_000,
      outcome: 'failed',
    });

    const createRes = await postPayout(partner.app, makePayload(), 'key-1');
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created).toMatchObject({
      amount: '10000',
      currency: 'INR',
      reference: 'claim-1',
      status: 'failed',
      metadata: { claimId: 'claim-1' },
      createdAt: 1_700_000_000_000,
    });

    const byIdRes = await partner.app.request(`/payouts/${created.id}`);
    expect(byIdRes.status).toBe(200);
    expect(await byIdRes.json()).toEqual(created);

    const byRefRes = await partner.app.request('/payouts?reference=claim-1');
    expect(byRefRes.status).toBe(200);
    expect(await byRefRes.json()).toEqual(created);
  });

  it('replays the saved first response for same key and same body (even with reordered JSON keys)', async () => {
    let executions = 0;
    const partner = createMockPartner({
      mode: 'strong',
      now: () => 1000,
      onExecute: async () => {
        executions += 1;
      },
    });

    const firstRes = await postPayout(partner.app, makePayload(), 'key-replay');
    const firstBody = await firstRes.json();
    expect(firstRes.status).toBe(201);

    const reorderedPayload = {
      metadata: { claimId: 'claim-1' },
      reference: 'claim-1',
      currency: 'INR',
      amount: '10000',
    };
    const replayRes = await postPayout(partner.app, reorderedPayload, 'key-replay');
    expect(replayRes.status).toBe(201);
    expect(await replayRes.json()).toEqual(firstBody);
    expect(executions).toBe(1);
    expect(await partner.store.listPayoutsByReference('claim-1')).toHaveLength(1);
  });

  it('returns 409 idempotency_conflict for same key with different body', async () => {
    const partner = createMockPartner({ mode: 'strong' });

    const firstRes = await postPayout(
      partner.app,
      makePayload({ amount: '10000' }),
      'key-conflict',
    );
    expect(firstRes.status).toBe(201);

    const conflictRes = await postPayout(
      partner.app,
      makePayload({ amount: '20000' }),
      'key-conflict',
    );
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toMatchObject({
      error: { code: 'idempotency_conflict' },
    });
    expect(await partner.store.listPayoutsByReference('claim-1')).toHaveLength(1);
  });

  it('returns 409 in_progress with Retry-After when a duplicate arrives while first is in flight', async () => {
    let markEntered: (() => void) | undefined;
    let releaseFirst: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const partner = createMockPartner({
      mode: 'strong',
      onExecute: async () => {
        markEntered?.();
        await gate;
      },
    });

    const firstPromise = postPayout(partner.app, makePayload(), 'key-inflight');
    await entered;

    const dupRes = await postPayout(partner.app, makePayload(), 'key-inflight');
    expect(dupRes.status).toBe(409);
    expect(dupRes.headers.get('Retry-After')).toBe('1');
    expect(await dupRes.json()).toMatchObject({
      error: { code: 'in_progress' },
    });

    releaseFirst?.();
    const firstRes = await firstPromise;
    expect(firstRes.status).toBe(201);
    const firstBody = await firstRes.json();

    const afterDoneRes = await postPayout(partner.app, makePayload(), 'key-inflight');
    expect(afterDoneRes.status).toBe(201);
    expect(await afterDoneRes.json()).toEqual(firstBody);
  });

  it('returns 409 idempotency_conflict (not in_progress) when same key and different body arrive in flight', async () => {
    let markEntered: (() => void) | undefined;
    let releaseFirst: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const partner = createMockPartner({
      mode: 'strong',
      onExecute: async () => {
        markEntered?.();
        await gate;
      },
    });

    const firstPromise = postPayout(
      partner.app,
      makePayload({ amount: '10000' }),
      'key-inflight-conflict',
    );
    await entered;

    const conflictRes = await postPayout(
      partner.app,
      makePayload({ amount: '20000' }),
      'key-inflight-conflict',
    );
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toMatchObject({
      error: { code: 'idempotency_conflict' },
    });

    releaseFirst?.();
    const firstRes = await firstPromise;
    expect(firstRes.status).toBe(201);
    expect(await partner.store.listPayoutsByReference('claim-1')).toHaveLength(1);
  });

  it('replays a 5xx response once execution began with kind json_error matching the original', async () => {
    let serviceExecutions = 0;
    const service = createPayoutService({
      mode: 'strong',
      store: new InMemoryPayoutStore(),
      newPayoutId: () => 'po_err_1',
      onExecute: async () => {
        serviceExecutions += 1;
        throw new Error('downstream bank gateway failed');
      },
    });

    const firstOutcome = await service.submitPayout({
      rawBody: makePayload(),
      idempotencyKey: 'key-500-svc',
      faultHeader: undefined,
    });
    expect(firstOutcome).toEqual({
      kind: 'json_error',
      status: 500,
      body: {
        error: { code: 'internal_error', message: 'downstream bank gateway failed' },
      },
    });

    const replayOutcome = await service.submitPayout({
      rawBody: makePayload(),
      idempotencyKey: 'key-500-svc',
      faultHeader: undefined,
    });
    expect(replayOutcome).toEqual(firstOutcome);
    expect(serviceExecutions).toBe(1);

    let httpExecutions = 0;
    const partner = createMockPartner({
      mode: 'strong',
      onExecute: async () => {
        httpExecutions += 1;
        throw new Error('downstream bank gateway failed');
      },
    });

    const firstRes = await postPayout(partner.app, makePayload(), 'key-500-http');
    expect(firstRes.status).toBe(500);
    const firstBody = await firstRes.json();

    const retryRes = await postPayout(partner.app, makePayload(), 'key-500-http');
    expect(retryRes.status).toBe(500);
    expect(await retryRes.json()).toEqual(firstBody);
    expect(httpExecutions).toBe(1);
  });

  it('returns 400 for validation errors (including unknown top-level keys) and does not save them under the key', async () => {
    const partner = createMockPartner({ mode: 'strong' });

    const invalidAmountRes = await postPayout(
      partner.app,
      makePayload({ amount: '10.5' }),
      'key-val',
    );
    expect(invalidAmountRes.status).toBe(400);
    expect(await invalidAmountRes.json()).toMatchObject({
      error: { code: 'validation_error' },
    });

    const unknownKeyRes = await postPayout(
      partner.app,
      makePayload({ extraTopLevelField: 'not-allowed' }),
      'key-val',
    );
    expect(unknownKeyRes.status).toBe(400);
    expect(await unknownKeyRes.json()).toMatchObject({
      error: { code: 'validation_error' },
    });

    const malformedJsonRes = await postPayout(partner.app, '{not-json', 'key-val');
    expect(malformedJsonRes.status).toBe(400);

    const retryValidRes = await postPayout(partner.app, makePayload(), 'key-val');
    expect(retryValidRes.status).toBe(201);
  });

  it('rejects empty or >255 char Idempotency-Key with 400 and accepts 255 characters', async () => {
    const partner = createMockPartner({ mode: 'strong' });

    const emptyRes = await postPayout(partner.app, makePayload(), '');
    expect(emptyRes.status).toBe(400);
    expect(await emptyRes.json()).toMatchObject({
      error: { code: 'validation_error' },
    });

    const tooLongKey = 'k'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1);
    const rejectedRes = await postPayout(partner.app, makePayload(), tooLongKey);
    expect(rejectedRes.status).toBe(400);
    expect(await rejectedRes.json()).toMatchObject({
      error: { code: 'validation_error' },
    });

    const maxKey = 'k'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH);
    const acceptedRes = await postPayout(partner.app, makePayload(), maxKey);
    expect(acceptedRes.status).toBe(201);
  });

  it('defaults key TTL to 24h when keyTtlMs is omitted (replays just before, new just after)', async () => {
    let nowMs = 1_000_000;
    const partner = createMockPartner({
      mode: 'strong',
      now: () => nowMs,
    });

    const firstRes = await postPayout(partner.app, makePayload(), 'key-default-ttl');
    expect(firstRes.status).toBe(201);
    const firstPayout = await firstRes.json();

    nowMs += DEFAULT_KEY_TTL_MS - 1;
    const beforeExpiryRes = await postPayout(partner.app, makePayload(), 'key-default-ttl');
    expect(beforeExpiryRes.status).toBe(201);
    expect(await beforeExpiryRes.json()).toEqual(firstPayout);

    nowMs += 1;
    const afterExpiryRes = await postPayout(partner.app, makePayload(), 'key-default-ttl');
    expect(afterExpiryRes.status).toBe(201);
    const secondPayout = await afterExpiryRes.json();
    expect(secondPayout.id).not.toBe(firstPayout.id);
    expect(await partner.store.listPayoutsByReference('claim-1')).toHaveLength(2);
  });

  it('expires keys after keyTtlMs using the injected clock and treats expired keys as new', async () => {
    let nowMs = 1_000_000;
    const partner = createMockPartner({
      mode: 'strong',
      now: () => nowMs,
      keyTtlMs: 5_000,
    });

    const firstRes = await postPayout(partner.app, makePayload(), 'key-ttl');
    expect(firstRes.status).toBe(201);
    const firstPayout = await firstRes.json();

    nowMs += 4_999;
    const beforeExpiryRes = await postPayout(partner.app, makePayload(), 'key-ttl');
    expect(beforeExpiryRes.status).toBe(201);
    expect(await beforeExpiryRes.json()).toEqual(firstPayout);

    nowMs += 1;
    const afterExpiryRes = await postPayout(partner.app, makePayload(), 'key-ttl');
    expect(afterExpiryRes.status).toBe(201);
    const secondPayout = await afterExpiryRes.json();
    expect(secondPayout.id).not.toBe(firstPayout.id);
    expect(await partner.store.listPayoutsByReference('claim-1')).toHaveLength(2);
  });

  it('creates a second payout when forgetKey is called', async () => {
    const partner = createMockPartner({ mode: 'strong' });

    const firstRes = await postPayout(partner.app, makePayload(), 'key-forget');
    expect(firstRes.status).toBe(201);
    const firstPayout = await firstRes.json();

    await partner.forgetKey('key-forget');

    const secondRes = await postPayout(partner.app, makePayload(), 'key-forget');
    expect(secondRes.status).toBe(201);
    const secondPayout = await secondRes.json();
    expect(secondPayout.id).not.toBe(firstPayout.id);
    expect(await partner.store.listPayoutsByReference('claim-1')).toHaveLength(2);
  });

  it('rejects metadata.claimId that differs from reference with 400 and does not save the key', async () => {
    const partner = createMockPartner({ mode: 'strong' });

    const mismatchRes = await postPayout(
      partner.app,
      makePayload({ metadata: { claimId: 'different-claim' } }),
      'key-claimid-mismatch',
    );
    expect(mismatchRes.status).toBe(400);
    expect(await mismatchRes.json()).toMatchObject({
      error: { code: 'validation_error' },
    });
    expect(await partner.store.listPayoutsByReference('claim-1')).toHaveLength(0);

    const validRes = await postPayout(partner.app, makePayload(), 'key-claimid-mismatch');
    expect(validRes.status).toBe(201);
    expect(await partner.store.listPayoutsByReference('claim-1')).toHaveLength(1);
  });

  it('accepts keyless POSTs (Stripe v1) and creates a separate payout for each', async () => {
    const partner = createMockPartner({ mode: 'strong' });

    const firstRes = await postPayout(partner.app, makePayload());
    const secondRes = await postPayout(partner.app, makePayload());
    expect(firstRes.status).toBe(201);
    expect(secondRes.status).toBe(201);
    const firstPayout = await firstRes.json();
    const secondPayout = await secondRes.json();

    expect(secondPayout.id).not.toBe(firstPayout.id);
    expect(await partner.store.listPayoutsByReference('claim-1')).toHaveLength(2);
  });

  it('returns 404 not_found for GET /payouts/<never-created id>', async () => {
    const partner = createMockPartner({ mode: 'strong' });

    const res = await partner.app.request('/payouts/po_never_created');
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      error: { code: 'not_found' },
    });
  });

  it('returns 400 validation_error for GET /payouts without a reference query', async () => {
    const partner = createMockPartner({ mode: 'strong' });

    const res = await partner.app.request('/payouts');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: { code: 'validation_error' },
    });
  });
});

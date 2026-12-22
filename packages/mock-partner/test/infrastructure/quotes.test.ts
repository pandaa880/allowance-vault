import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  InMemoryPayoutStore,
  InvalidRequest,
  MockPartnerClient,
  createMockPartner,
  generateWebhookSecret,
  quoteSchema,
} from '../../src/index.js';
import { startTestPartner, type StartedTestPartner } from '../support/http-server.js';
import {
  createQuoteId,
  looseRecordSchema,
  payoutBody,
  postPayout,
  postQuote,
  readAs,
} from '../support/requests.js';
import { makePayout } from '../support/webhook.js';

const START = 1_000_000;

function makePartner(mode: 'strong' | 'weak' = 'strong') {
  let clock = START;
  const partner = createMockPartner({ mode, now: () => clock });
  return {
    partner,
    app: partner.app,
    setClock: (ms: number): void => {
      clock = ms;
    },
  };
}

let runningServer: StartedTestPartner | undefined;

afterEach(async () => {
  if (runningServer) {
    const server = runningServer;
    runningServer = undefined;
    await server.close();
  }
});

describe('quotes on POST /payouts', () => {
  it('Q1 refuses a quote that would floor to 0 paise (USDC debited, nothing delivered)', async () => {
    const { app } = makePartner();
    // 118 base units × 8469 paise / 1e6 = 0.99 paise → floors to 0.
    const res = await postQuote(app, { sourceAmount: '118' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'validation_error' } });
    expect((await postQuote(app, { sourceAmount: '119' })).status).toBe(201);
  });

  it('Q2 setBaseRate changes new quotes only', async () => {
    const { partner, app } = makePartner();
    const before = await readAs(await postQuote(app), quoteSchema);
    partner.setBaseRate(9_000n);
    const after = await readAs(await postQuote(app), quoteSchema);
    expect(before.ratePaisePerUsdc).toBe('8469');
    expect(after.ratePaisePerUsdc).toBe('8955');

    // The first quote is still honoured at its own rate.
    const res = await postPayout(app, payoutBody('claim-q2', { quoteId: before.id }), 'key-q2');
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ quoteId: before.id, targetAmount: '84690' });
  });

  it('default quote ids are not repeated by a restarted partner', async () => {
    const first = await createQuoteId(makePartner().app);
    const afterRestart = await createQuoteId(makePartner().app);
    expect(afterRestart).not.toBe(first);
  });

  it('a spent quote is reported as used, not expired, so the caller never re-quotes it', async () => {
    const { app, setClock } = makePartner();
    const id = await createQuoteId(app);
    const spent = await postPayout(app, payoutBody('claim-spent', { quoteId: id }), 'key-a');
    expect(spent.status).toBe(201);

    setClock(START + 60_000);
    const again = await postPayout(app, payoutBody('claim-spent', { quoteId: id }), 'key-b');
    expect(await again.json()).toMatchObject({ error: { code: 'quote_already_used' } });
  });

  it('Q3 a quote is good at expiresAt - 1 and refused at expiresAt, with nothing debited', async () => {
    let clock = START;
    const scheduledDeliveries: unknown[] = [];
    const partner = createMockPartner({
      mode: 'strong',
      now: () => clock,
      webhook: {
        url: 'https://receiver.test/hook',
        secret: generateWebhookSecret(),
        schedule: (fn) => {
          scheduledDeliveries.push(fn);
        },
      },
    });
    const early = await createQuoteId(partner.app);
    const late = await createQuoteId(partner.app);

    clock = START + 60_000 - 1;
    const accepted = await postPayout(partner.app, payoutBody('claim-q3-ok', { quoteId: early }));
    expect(accepted.status).toBe(201);
    expect(scheduledDeliveries).toHaveLength(1);

    clock = START + 60_000;
    const refused = await postPayout(partner.app, payoutBody('claim-q3', { quoteId: late }));
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ error: { code: 'quote_expired' } });
    expect(await partner.store.listPayoutsByReference('claim-q3')).toHaveLength(0);
    expect(scheduledDeliveries).toHaveLength(1);
  });

  it('Q4 after quote_expired the same Idempotency-Key works with a fresh quote', async () => {
    const { partner, app, setClock } = makePartner();
    const stale = await createQuoteId(app);
    setClock(START + 60_000);
    const refused = await postPayout(app, payoutBody('claim-q4', { quoteId: stale }), 'key-q4');
    expect(refused.status).toBe(422);

    const fresh = await createQuoteId(app);
    const retry = await postPayout(app, payoutBody('claim-q4', { quoteId: fresh }), 'key-q4');
    expect(retry.status).toBe(201);
    expect(await partner.store.listPayoutsByReference('claim-q4')).toHaveLength(1);
  });

  it('Q5 replay of a completed key after its quote expired returns the stored payout', async () => {
    const { partner, app, setClock } = makePartner();
    const id = await createQuoteId(app);
    const body = payoutBody('claim-q5', { quoteId: id });
    const first = await postPayout(app, body, 'key-q5');
    expect(first.status).toBe(201);
    const created = await first.json();

    setClock(START + 10 * 60_000);
    const replay = await postPayout(app, body, 'key-q5');
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(created);
    expect(await partner.store.listPayoutsByReference('claim-q5')).toHaveLength(1);
  });

  it('Q6 unknown quote 404, mismatch 400, reuse by another reference 409, same key replays', async () => {
    const { app } = makePartner();
    const unknown = await postPayout(app, payoutBody('claim-q6a', { quoteId: 'qt_nope' }), 'k6a');
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: { code: 'quote_not_found' } });

    const id = await createQuoteId(app);
    const wrongAmount = await postPayout(
      app,
      payoutBody('claim-q6b', { quoteId: id, amount: '10000001' }),
      'k6b',
    );
    expect(wrongAmount.status).toBe(400);
    const wrongCurrency = await postPayout(
      app,
      payoutBody('claim-q6c', { quoteId: id, currency: 'INR' }),
      'k6c',
    );
    expect(wrongCurrency.status).toBe(400);

    const used = await postPayout(app, payoutBody('claim-q6d', { quoteId: id }), 'k6d');
    expect(used.status).toBe(201);
    const reuse = await postPayout(app, payoutBody('claim-q6e', { quoteId: id }), 'k6e');
    expect(reuse.status).toBe(409);
    expect(await reuse.json()).toMatchObject({ error: { code: 'quote_already_used' } });

    const replay = await postPayout(app, payoutBody('claim-q6d', { quoteId: id }), 'k6d');
    expect(replay.status).toBe(201);
  });

  it('Q6 a refused request is not stored under its key (the key stays usable)', async () => {
    const { app } = makePartner();
    const mismatch = await postPayout(
      app,
      payoutBody('claim-q6f', { quoteId: 'qt_nope' }),
      'key-q6f',
    );
    expect(mismatch.status).toBe(404);
    const plain = await postPayout(app, payoutBody('claim-q6f', {}), 'key-q6f');
    // A different body under a forgotten key is a new request, not an idempotency_conflict.
    expect(plain.status).toBe(201);
  });

  it('Q6 weak mode returns the deduped payout first, then runs quote checks', async () => {
    const { app } = makePartner('weak');
    const first = await postPayout(app, payoutBody('claim-q6w'));
    expect(first.status).toBe(201);
    const deduped = await postPayout(app, payoutBody('claim-q6w', { quoteId: 'qt_nope' }));
    expect(deduped.status).toBe(200);
    const other = await postPayout(app, payoutBody('claim-q6x', { quoteId: 'qt_nope' }));
    expect(other.status).toBe(404);
  });

  it('Q6 a quoteId over 255 characters is a validation_error', async () => {
    const { app } = makePartner();
    const res = await postPayout(app, payoutBody('claim-q6l', { quoteId: 'q'.repeat(256) }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'validation_error' } });
  });

  it('Q9 one quote backs one payout: a second key, or no key at all, gets 409', async () => {
    const { partner, app } = makePartner();
    const id = await createQuoteId(app);
    const body = payoutBody('claim-q9', { quoteId: id });
    expect((await postPayout(app, body, 'key-q9a')).status).toBe(201);

    const second = await postPayout(app, body, 'key-q9b');
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: { code: 'quote_already_used' } });
    expect(await partner.store.listPayoutsByReference('claim-q9')).toHaveLength(1);

    const keyless = await createQuoteId(app);
    const keylessBody = payoutBody('claim-q9k', { quoteId: keyless });
    expect((await postPayout(app, keylessBody)).status).toBe(201);
    expect((await postPayout(app, keylessBody)).status).toBe(409);
    expect(await partner.store.listPayoutsByReference('claim-q9k')).toHaveLength(1);
  });

  it('Q9 a refused second key is released, so the key can be retried with a fresh quote', async () => {
    const { partner, app } = makePartner();
    const id = await createQuoteId(app);
    expect((await postPayout(app, payoutBody('claim-q9r', { quoteId: id }), 'k-a')).status).toBe(
      201,
    );
    expect((await postPayout(app, payoutBody('claim-q9s', { quoteId: id }), 'k-b')).status).toBe(
      409,
    );
    const fresh = await createQuoteId(app);
    const retry = await postPayout(app, payoutBody('claim-q9s', { quoteId: fresh }), 'k-b');
    expect(retry.status).toBe(201);
    expect(await partner.store.listPayoutsByReference('claim-q9s')).toHaveLength(1);
  });

  it('Q9 two concurrent keys on one quote: one 201, one 409, one payout', async () => {
    const { partner, app } = makePartner();
    const id = await createQuoteId(app);
    const body = payoutBody('claim-q9c', { quoteId: id });
    const responses = await Promise.all([
      postPayout(app, body, 'key-q9c1'),
      postPayout(app, body, 'key-q9c2'),
    ]);
    expect(responses.map((r) => r.status).toSorted((x, y) => x - y)).toEqual([201, 409]);
    expect(await partner.store.listPayoutsByReference('claim-q9c')).toHaveLength(1);
  });

  it('Q10 a 500 during execution leaves the quote unconsumed', async () => {
    let failNext = true;
    const partner = createMockPartner({
      mode: 'strong',
      now: () => START,
      onExecute: async () => {
        if (failNext) {
          failNext = false;
          throw new Error('boom');
        }
      },
    });
    const id = await createQuoteId(partner.app);
    const body = payoutBody('claim-q10', { quoteId: id });
    const failed = await postPayout(partner.app, body, 'key-q10a');
    expect(failed.status).toBe(500);
    expect(await partner.store.isQuoteConsumed(id)).toBe(false);

    const retry = await postPayout(partner.app, body, 'key-q10b');
    expect(retry.status).toBe(201);
    expect(await partner.store.isQuoteConsumed(id)).toBe(true);
  });

  it('Q11 checks run in order and a refusal never reaches execution', async () => {
    let clock = START;
    const onExecute = vi.fn<() => Promise<void>>(async () => {});
    let counter = 0;
    const partner = createMockPartner({
      mode: 'strong',
      now: () => clock,
      newQuoteId: () => `qt_custom_${++counter}`,
      onExecute,
    });
    const app = partner.app;
    const stale = await createQuoteId(app);
    const spent = await createQuoteId(app);
    expect(stale).toBe('qt_custom_1');
    expect(
      (await postPayout(app, payoutBody('claim-q11a', { quoteId: spent }), 'k-a')).status,
    ).toBe(201);
    expect(onExecute).toHaveBeenCalledTimes(1);

    clock = START + 60_000;
    // Expired and mismatched: the mismatch (400) is reported before the expiry (422).
    const mismatch = await postPayout(
      app,
      payoutBody('claim-q11b', { quoteId: stale, amount: '10000001' }),
      'k-b',
    );
    expect(mismatch.status).toBe(400);
    // Expired and already used: the reuse (409) is reported before the expiry (422).
    const expiredAndUsed = await postPayout(
      app,
      payoutBody('claim-q11c', { quoteId: spent }),
      'k-c',
    );
    expect(expiredAndUsed.status).toBe(409);
    expect(
      (await postPayout(app, payoutBody('claim-q11d', { quoteId: 'qt_nope' }), 'k-d')).status,
    ).toBe(404);
    expect(onExecute).toHaveBeenCalledTimes(1);
  });

  it('Q9b the losing key of a concurrent race retries with a fresh quote', async () => {
    const { partner, app } = makePartner();
    const id = await createQuoteId(app);
    const body = payoutBody('claim-q9b', { quoteId: id });
    const keys = ['key-q9b1', 'key-q9b2'];
    const responses = await Promise.all(keys.map((key) => postPayout(app, body, key)));
    const loser = keys[responses.findIndex((res) => res.status === 409)];
    expect(loser).toBeDefined();

    const fresh = await createQuoteId(app);
    const retry = await postPayout(app, payoutBody('claim-q9b', { quoteId: fresh }), loser);
    expect(retry.status).toBe(201);
    expect(await partner.store.listPayoutsByReference('claim-q9b')).toHaveLength(2);
  });

  it('Q9b two concurrent keyless requests sharing one quote: one 201, one 409', async () => {
    const { partner, app } = makePartner();
    const id = await createQuoteId(app);
    const body = payoutBody('claim-q9bk', { quoteId: id });
    const responses = await Promise.all([postPayout(app, body), postPayout(app, body)]);
    expect(responses.map((r) => r.status).toSorted((x, y) => x - y)).toEqual([201, 409]);
    expect(await partner.store.listPayoutsByReference('claim-q9bk')).toHaveLength(1);
  });

  it('Q12b a custom quoteTtlMs sets expiresAt; out-of-range values are InvalidRequest', async () => {
    const partner = createMockPartner({
      mode: 'strong',
      now: () => START,
      fx: { quoteTtlMs: 5_000 },
    });
    const quote = await readAs(await postQuote(partner.app), quoteSchema);
    expect(quote.expiresAt).toBe(START + 5_000);

    const week = 7 * 24 * 60 * 60 * 1000;
    expect(() => createMockPartner({ mode: 'strong', fx: { quoteTtlMs: week } })).not.toThrow();
    for (const quoteTtlMs of [0, -1, 1.5, Number.NaN, week + 1]) {
      expect(() => createMockPartner({ mode: 'strong', fx: { quoteTtlMs } })).toThrow(
        InvalidRequest,
      );
    }
  });

  it('Q13 a quote that expires during execution is refused and stays unconsumed', async () => {
    let clock = START;
    let slow = true;
    const partner = createMockPartner({
      mode: 'strong',
      now: () => clock,
      onExecute: async () => {
        if (slow) {
          slow = false;
          clock = START + 60_000;
        }
      },
    });
    const id = await createQuoteId(partner.app);
    const refused = await postPayout(
      partner.app,
      payoutBody('claim-q13', { quoteId: id }),
      'key-q13',
    );
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ error: { code: 'quote_expired' } });
    expect(await partner.store.listPayoutsByReference('claim-q13')).toHaveLength(0);
    expect(await partner.store.isQuoteConsumed(id)).toBe(false);

    const fresh = await createQuoteId(partner.app);
    const retry = await postPayout(
      partner.app,
      payoutBody('claim-q13', { quoteId: fresh }),
      'key-q13',
    );
    expect(retry.status).toBe(201);
  });

  it('Q14 two concurrent saves with one quote: one saved, one quote_already_used', async () => {
    const { partner, app } = makePartner();
    const quote = { id: await createQuoteId(app), nowMs: START };
    const outcomes = await Promise.all([
      partner.store.savePayout(makePayout({ id: 'po_a' }), { quote }),
      partner.store.savePayout(makePayout({ id: 'po_b' }), { quote }),
    ]);
    expect(outcomes).toEqual(['saved', 'quote_already_used']);
    expect(await partner.store.findPayoutById('po_b')).toBeUndefined();
    // Spent and expired: the store reports the use first.
    const late = { id: quote.id, nowMs: START + 60_000 };
    expect(await partner.store.savePayout(makePayout({ id: 'po_c' }), { quote: late })).toBe(
      'quote_already_used',
    );
  });

  it('Q14 a save that throws leaves the quote unconsumed', async () => {
    const { partner, app } = makePartner();
    const id = await createQuoteId(app);
    await partner.store.savePayout(makePayout({ id: 'po_taken' }));
    await expect(
      partner.store.savePayout(makePayout({ id: 'po_taken' }), { quote: { id, nowMs: START } }),
    ).rejects.toThrow('already exists');
    expect(await partner.store.isQuoteConsumed(id)).toBe(false);
  });

  it('Q14 a saved quote cannot be overwritten', async () => {
    const { partner, app } = makePartner();
    const quote = await readAs(await postQuote(app), quoteSchema);
    await expect(partner.store.saveQuote(quote)).rejects.toThrow('already exists');
  });

  it('Q15 a store error while checking the quote releases the key', async () => {
    class FlakyStore extends InMemoryPayoutStore {
      failNext = true;
      override async findQuote(id: string) {
        if (this.failNext) {
          this.failNext = false;
          throw new Error('store down');
        }
        return super.findQuote(id);
      }
    }
    const partner = createMockPartner({ mode: 'strong', store: new FlakyStore() });
    const id = await createQuoteId(partner.app);
    const body = payoutBody('claim-q15', { quoteId: id });
    expect((await postPayout(partner.app, body, 'key-q15')).status).toBe(500);
    expect((await postPayout(partner.app, body, 'key-q15')).status).toBe(201);
  });

  it('Q16 forgetting a claim never deletes a completed record', async () => {
    const store = new InMemoryPayoutStore();
    const claim = { key: 'k', canonicalRequest: '{}', createdAt: 5, expiresAt: 100 };
    await store.claimIdempotencyKey(claim, 5);
    await store.completeIdempotencyKey('k', 5, 201, {});
    await store.forgetIdempotencyKey('k', 5);
    expect(await store.claimIdempotencyKey(claim, 6)).toMatchObject({
      outcome: 'exists',
      record: { state: 'completed' },
    });
  });

  it('Q7 a request without quoteId behaves as in slice 1', async () => {
    const { app } = makePartner();
    const res = await postPayout(app, payoutBody('claim-q7', { currency: 'INR', amount: '5000' }));
    expect(res.status).toBe(201);
    const payout = await readAs(res, looseRecordSchema);
    expect(payout).not.toHaveProperty('quoteId');
    expect(payout).not.toHaveProperty('targetAmount');
    expect(payout).not.toHaveProperty('targetCurrency');
  });
});

describe('MockPartnerClient quotes', () => {
  it('Q8 quote() round-trips and submit passes quoteId through', async () => {
    runningServer = await startTestPartner({ mode: 'strong', now: () => START });
    const client = new MockPartnerClient({ baseUrl: runningServer.baseUrl, timeoutMs: 2_000 });

    const quoted = await client.quote({
      sourceAmount: '10000000',
      sourceCurrency: 'USDC',
      targetCurrency: 'INR',
    });
    expect(quoted.ok).toBe(true);
    if (!quoted.ok) return;
    expect(quoted.value).toMatchObject({ targetAmount: '84690', expiresAt: START + 60_000 });

    const submitted = await client.submit({
      idempotencyKey: 'client-q8',
      amount: '10000000',
      currency: 'USDC',
      reference: 'claim-q8',
      quoteId: quoted.value.id,
    });
    expect(submitted.ok).toBe(true);
    const enquired = await client.enquire('claim-q8');
    expect(enquired.ok && enquired.value.targetAmount).toBe('84690');
  });

  it('Q8 maps 422 quote_expired to QuoteExpired, other quote refusals to UnexpectedStatus', async () => {
    let clock = START;
    runningServer = await startTestPartner({ mode: 'strong', now: () => clock });
    const client = new MockPartnerClient({ baseUrl: runningServer.baseUrl, timeoutMs: 2_000 });
    const quoted = await client.quote({
      sourceAmount: '10000000',
      sourceCurrency: 'USDC',
      targetCurrency: 'INR',
    });
    if (!quoted.ok) throw new Error('quote failed');

    clock = START + 60_000;
    const expired = await client.submit({
      idempotencyKey: 'client-q8-exp',
      amount: '10000000',
      currency: 'USDC',
      reference: 'claim-q8-exp',
      quoteId: quoted.value.id,
    });
    expect(expired).toMatchObject({ ok: false, error: { kind: 'QuoteExpired' } });

    const missing = await client.submit({
      idempotencyKey: 'client-q8-missing',
      amount: '10000000',
      currency: 'USDC',
      reference: 'claim-q8-missing',
      quoteId: 'qt_nope',
    });
    expect(missing).toMatchObject({
      ok: false,
      error: { kind: 'UnexpectedStatus', status: 404, code: 'quote_not_found' },
    });
  });

  it('Q8b maps 409 quote_already_used to UnexpectedStatus and a bad quote body to ValidationError', async () => {
    runningServer = await startTestPartner({ mode: 'strong', now: () => START });
    const client = new MockPartnerClient({ baseUrl: runningServer.baseUrl, timeoutMs: 2_000 });
    const quoted = await client.quote({
      sourceAmount: '10000000',
      sourceCurrency: 'USDC',
      targetCurrency: 'INR',
    });
    if (!quoted.ok) throw new Error('quote failed');
    const intent = (reference: string) => ({
      idempotencyKey: `client-${reference}`,
      amount: '10000000',
      currency: 'USDC',
      reference,
      quoteId: quoted.value.id,
    });
    expect((await client.submit(intent('claim-q8b-1'))).ok).toBe(true);
    expect(await client.submit(intent('claim-q8b-2'))).toMatchObject({
      ok: false,
      error: { kind: 'UnexpectedStatus', status: 409, code: 'quote_already_used' },
    });

    const bad = await client.quote({
      sourceAmount: '118',
      sourceCurrency: 'USDC',
      targetCurrency: 'INR',
    });
    expect(bad).toMatchObject({ ok: false, error: { kind: 'ValidationError' } });
  });

  it('Q8c submit returns what the partner committed to, and enquire parses a reversal', async () => {
    runningServer = await startTestPartner({ mode: 'strong', now: () => START });
    const client = new MockPartnerClient({ baseUrl: runningServer.baseUrl, timeoutMs: 2_000 });
    const quoted = await client.quote({
      sourceAmount: '10000000',
      sourceCurrency: 'USDC',
      targetCurrency: 'INR',
    });
    if (!quoted.ok) throw new Error('quote failed');

    const submitted = await client.submit({
      idempotencyKey: 'client-q8c',
      amount: '10000000',
      currency: 'USDC',
      reference: 'claim-q8c',
      quoteId: quoted.value.id,
    });
    expect(submitted).toMatchObject({
      ok: true,
      value: { quoteId: quoted.value.id, targetAmount: '84690', targetCurrency: 'INR' },
    });
    if (!submitted.ok) return;

    await runningServer.partner.reversePayout(submitted.value.payoutId, 'bank_return');
    expect(await client.enquire('claim-q8c')).toMatchObject({
      ok: true,
      value: { status: 'reversed', reversedAt: START, reversalReason: 'bank_return' },
    });
  });

  it('Q8c quote() with a bad request throws InvalidRequest without calling fetch', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = new MockPartnerClient({
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 1_000,
      fetch,
    });
    await expect(
      client.quote({ sourceAmount: '0', sourceCurrency: 'USDC', targetCurrency: 'INR' }),
    ).rejects.toThrow(InvalidRequest);
    expect(fetch).not.toHaveBeenCalled();
  });
});

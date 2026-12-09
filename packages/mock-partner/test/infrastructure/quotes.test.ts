import { afterEach, describe, expect, it } from 'vitest';
import {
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
    const res = await postPayout(app, payoutBody('claim-q2', { quoteId: 'qt_mock_1' }), 'key-q2');
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ quoteId: 'qt_mock_1', targetAmount: '84690' });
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
});

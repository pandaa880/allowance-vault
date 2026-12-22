import { describe, expect, it } from 'vitest';
import { createMockPartner } from '../../src/index.js';
import { createQuoteId, looseRecordSchema, payoutBody, postPayout } from '../support/requests.js';

function setup() {
  let clock = 1_000;
  let counter = 0;
  const partner = createMockPartner({
    mode: 'strong',
    admin: true,
    now: () => clock,
    newPayoutId: () => `po_s_${++counter}`,
  });
  return {
    partner,
    at: (ms: number): void => {
      clock = ms;
    },
  };
}

async function statement(
  app: ReturnType<typeof createMockPartner>['app'],
  query: string,
): Promise<Response> {
  return app.request(`/statements${query}`);
}

async function lines(res: Response): Promise<Array<Record<string, unknown>>> {
  const text = await res.text();
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => looseRecordSchema.parse(JSON.parse(line)));
}

describe('GET /statements', () => {
  it('S1 lists paid and reversed (two lines); failed and pending produce none', async () => {
    const { partner, at } = setup();
    at(1_000);
    await postPayout(partner.app, payoutBody('c-paid'), 'k1');
    at(2_000);
    await postPayout(partner.app, payoutBody('c-rev'), 'k2');
    at(3_000);
    await partner.reversePayout('po_s_2', 'bank_return');
    for (const outcome of ['failed', 'pending'] as const) {
      const other = createMockPartner({ mode: 'strong', outcome, now: () => 1_500 });
      await postPayout(other.app, payoutBody(`c-${outcome}`), 'k');
      const res = await statement(other.app, '?from=0&to=10000');
      expect(await res.text()).toBe('');
    }

    const res = await statement(partner.app, '?from=0&to=10000');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/x-ndjson');
    expect(await lines(res)).toEqual([
      {
        type: 'payout',
        payoutId: 'po_s_1',
        reference: 'c-paid',
        amount: '10000000',
        currency: 'USDC',
        status: 'paid',
        at: 1_000,
      },
      {
        type: 'payout',
        payoutId: 'po_s_2',
        reference: 'c-rev',
        amount: '10000000',
        currency: 'USDC',
        status: 'paid',
        at: 2_000,
      },
      {
        type: 'reversal',
        payoutId: 'po_s_2',
        reference: 'c-rev',
        amount: '10000000',
        currency: 'USDC',
        status: 'reversed',
        reason: 'bank_return',
        at: 3_000,
      },
    ]);
  });

  it('S1 from is inclusive, to is exclusive, and a reversal line is bounded by reversedAt', async () => {
    const { partner, at } = setup();
    at(1_000);
    await postPayout(partner.app, payoutBody('c-a'), 'ka');
    at(2_000);
    await postPayout(partner.app, payoutBody('c-b'), 'kb');
    at(3_000);
    await partner.reversePayout('po_s_1', 'other');

    expect(
      (await lines(await statement(partner.app, '?from=1000&to=2000'))).map((l) => l.at),
    ).toEqual([1_000]);
    expect(
      (await lines(await statement(partner.app, '?from=1001&to=3000'))).map((l) => l.at),
    ).toEqual([2_000]);
    const onlyReversal = await lines(await statement(partner.app, '?from=3000&to=3001'));
    expect(onlyReversal.map((l) => l.type)).toEqual(['reversal']);
  });

  it('S1 sorts by time then payout id and a quoted payout carries the target fields', async () => {
    const { partner, at } = setup();
    at(5_000);
    const quoteId = await createQuoteId(partner.app);
    await postPayout(partner.app, payoutBody('c-first', { quoteId }), 'k1');
    await postPayout(partner.app, payoutBody('c-second'), 'k2');
    at(4_000);
    await postPayout(partner.app, payoutBody('c-earlier'), 'k3');

    const result = await lines(await statement(partner.app, '?from=0&to=9999'));
    expect(result.map((l) => l.payoutId)).toEqual(['po_s_3', 'po_s_1', 'po_s_2']);
    expect(result[1]).toMatchObject({ targetAmount: '84690', targetCurrency: 'INR' });
    expect(result[2]).not.toHaveProperty('targetAmount');
  });

  it('S3 a payout reversed in the same ms lists the payout line first, with target fields on both', async () => {
    const { partner, at } = setup();
    at(5_000);
    const quoteId = await createQuoteId(partner.app);
    await postPayout(partner.app, payoutBody('c-same-ms', { quoteId }), 'k1');
    await partner.reversePayout('po_s_1', 'other');

    const result = await lines(await statement(partner.app, '?from=0&to=9999'));
    expect(result.map((l) => l.type)).toEqual(['payout', 'reversal']);
    expect(result[0]).toMatchObject({ at: 5_000, targetAmount: '84690', targetCurrency: 'INR' });
    expect(result[1]).toMatchObject({ at: 5_000, targetAmount: '84690', targetCurrency: 'INR' });
  });

  it('S3b a reversal line outside the payout line range still carries the target fields', async () => {
    const { partner, at } = setup();
    at(5_000);
    const quoteId = await createQuoteId(partner.app);
    await postPayout(partner.app, payoutBody('c-quoted-rev', { quoteId }), 'k1');
    at(6_000);
    await partner.reversePayout('po_s_1', 'other');

    const result = await lines(await statement(partner.app, '?from=6000&to=9999'));
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      type: 'reversal',
      targetAmount: '84690',
      targetCurrency: 'INR',
    });
  });

  it('S3 the largest safe integer is a valid bound, one more is not', async () => {
    const { partner } = setup();
    const max = await statement(partner.app, '?from=0&to=9007199254740991');
    expect(max.status).toBe(200);
    expect((await statement(partner.app, '?from=0&to=9007199254740992')).status).toBe(400);
    // Leading zeros are not canonical integers.
    expect((await statement(partner.app, '?from=01&to=2')).status).toBe(400);
  });

  it('S2 bad query parameters are 400 and an empty range is an empty 200', async () => {
    const { partner } = setup();
    for (const query of [
      '',
      '?from=1',
      '?to=1',
      '?from=a&to=2',
      '?from=1.5&to=2',
      '?from=-1&to=2',
      '?from=5&to=4',
    ]) {
      const res = await statement(partner.app, query);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: 'validation_error' } });
    }
    const empty = await statement(partner.app, '?from=5&to=5');
    expect(empty.status).toBe(200);
    expect(await empty.text()).toBe('');
  });
});

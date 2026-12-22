import { describe, expect, it } from 'vitest';
import {
  InvalidRequest,
  createMockPartner,
  quoteSchema,
  quotedRate,
  targetPaise,
} from '../../src/index.js';
import { looseRecordSchema, postQuote, readAs } from '../support/requests.js';

/** Small seeded generator so the sweep below is the same on every run. */
function lcg(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state;
  };
}

describe('quote math', () => {
  it('Q1 base 8_512 with 50 bps spread quotes 8_469 and floors the target', async () => {
    expect(quotedRate(8_512n, 50)).toBe(8_469n);
    expect(targetPaise(123_456_789n, 8_469n)).toBe(1_045_555n);

    const partner = createMockPartner({ mode: 'strong', now: () => 1_000 });
    const res = await postQuote(partner.app, { sourceAmount: '123456789' });
    expect(res.status).toBe(201);
    expect(await readAs(res, looseRecordSchema)).toEqual({
      id: expect.stringMatching(/^qt_mock_/),
      sourceAmount: '123456789',
      sourceCurrency: 'USDC',
      targetAmount: '1045555',
      targetCurrency: 'INR',
      ratePaisePerUsdc: '8469',
      createdAt: 1_000,
      expiresAt: 61_000,
    });
  });

  it('Q1 sweep: target never exceeds source x base / 1e6, and every wire value is a string', async () => {
    const next = lcg(7);
    const partner = createMockPartner({ mode: 'strong', fx: { spreadBps: 125 } });
    for (let i = 0; i < 200; i += 1) {
      const source = BigInt(next()) * BigInt(next() % 1_000) + 1n;
      const res = await postQuote(partner.app, { sourceAmount: String(source) });
      expect(res.status).toBe(201);
      const quote = await readAs(res, quoteSchema);
      expect(typeof quote.sourceAmount).toBe('string');
      expect(typeof quote.targetAmount).toBe('string');
      expect(typeof quote.ratePaisePerUsdc).toBe('string');
      expect(BigInt(quote.targetAmount)).toBeLessThanOrEqual((source * 8_512n) / 1_000_000n);
    }
  });

  it('Q1 sweep across base rates and spreads, past Number.MAX_SAFE_INTEGER', async () => {
    const source = 9_007_199_254_740_993_000_001n;
    for (const [base, spreadBps] of [
      [8_512n, 0],
      [10_000n, 9_999],
      [123_456_789n, 9_999],
    ] as const) {
      const partner = createMockPartner({
        mode: 'strong',
        fx: { baseRatePaisePerUsdc: base, spreadBps },
      });
      const res = await postQuote(partner.app, { sourceAmount: String(source) });
      const quote = await readAs(res, quoteSchema);
      const rate = (base * BigInt(10_000 - spreadBps)) / 10_000n;
      expect(quote.ratePaisePerUsdc).toBe(String(rate));
      expect(quote.targetAmount).toBe(String((source * rate) / 1_000_000n));
    }
    expect(() => quotedRate(8_512n, 0.5)).toThrow(InvalidRequest);
  });

  it('Q1 rejects an out-of-range spread and a non-positive base rate', () => {
    expect(() => createMockPartner({ mode: 'strong', fx: { spreadBps: 10_001 } })).toThrow(
      InvalidRequest,
    );
    expect(() => createMockPartner({ mode: 'strong', fx: { spreadBps: -1 } })).toThrow(
      InvalidRequest,
    );
    expect(() => createMockPartner({ mode: 'strong', fx: { spreadBps: 0.5 } })).toThrow(
      InvalidRequest,
    );
    expect(() => createMockPartner({ mode: 'strong', fx: { baseRatePaisePerUsdc: 0n } })).toThrow(
      InvalidRequest,
    );
    const partner = createMockPartner({ mode: 'strong' });
    expect(() => partner.setBaseRate(-5n)).toThrow(InvalidRequest);
  });

  it('Q12 spreadBps 10_000 and a rate that quotes 0 paise per USDC are InvalidRequest', () => {
    expect(() => createMockPartner({ mode: 'strong', fx: { spreadBps: 10_000 } })).toThrow(
      InvalidRequest,
    );
    expect(() => createMockPartner({ mode: 'strong', fx: { spreadBps: 9_999 } })).toThrow(
      InvalidRequest,
    );
    // 1 paise at 50 bps floors to 0, so a configured base of 1 is refused too.
    expect(() =>
      createMockPartner({ mode: 'strong', fx: { baseRatePaisePerUsdc: 1n, spreadBps: 50 } }),
    ).toThrow(InvalidRequest);

    const partner = createMockPartner({ mode: 'strong' });
    expect(() => partner.setBaseRate(1n)).toThrow(InvalidRequest);
    // 2 paise at 50 bps floors to 1, the smallest rate that still quotes.
    expect(() => partner.setBaseRate(2n)).not.toThrow();
  });

  it('Q1 refuses other currencies and unknown fields with validation_error', async () => {
    const partner = createMockPartner({ mode: 'strong' });
    for (const overrides of [
      { sourceCurrency: 'USD' },
      { targetCurrency: 'EUR' },
      { sourceAmount: '0' },
      { sourceAmount: '1.5' },
      { extra: true },
    ]) {
      const res = await postQuote(partner.app, overrides);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: 'validation_error' } });
    }
  });
});

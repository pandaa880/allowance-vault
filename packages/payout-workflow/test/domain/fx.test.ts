import type { Quote } from '@allowance-vault/mock-partner';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_QUOTE_POLICY,
  isExpired,
  isRateString,
  matchesBoundQuote,
  quoteMismatch,
  withinBand,
} from '../../src/domain/fx.js';

const claim = { claimId: 'c', scope: 's', currency: 'USDC', amount: '1234567' } as const;

const quote: Quote = {
  id: 'qt_1',
  sourceAmount: '1234567',
  sourceCurrency: 'USDC',
  targetAmount: '10493',
  targetCurrency: 'INR',
  ratePaisePerUsdc: '8500',
  createdAt: 1_000,
  expiresAt: 61_000,
};

describe('FX rules', () => {
  it('Q2 exactly 1 % worse proceeds, one paise beyond does not', () => {
    expect(withinBand('8415', '8500', 100)).toBe(true);
    expect(withinBand('8414', '8500', 100)).toBe(false);
    // 1 % of 8469 is not a whole number of paise: 8385 is inside, 8384 is beyond.
    expect(withinBand('8385', '8469', 100)).toBe(true);
    expect(withinBand('8384', '8469', 100)).toBe(false);
  });

  it('Q3 a better rate proceeds: the band has one side', () => {
    expect(withinBand('8925', '8500', 100)).toBe(true);
  });

  it('Q4 a quote is expired from its expiry instant on', () => {
    expect(isExpired(61_000, 60_999)).toBe(false);
    expect(isExpired(61_000, 61_000)).toBe(true);
  });

  it('P1 a payout matches only the bound quote id, target and target currency', () => {
    const bound = { quoteId: 'qt_1', targetPaise: '10493' };
    const paid = { quoteId: 'qt_1', targetAmount: '10493', targetCurrency: 'INR' };
    expect(matchesBoundQuote(paid, bound)).toBe(true);
    expect(matchesBoundQuote({ ...paid, quoteId: 'qt_2' }, bound)).toBe(false);
    expect(matchesBoundQuote({ ...paid, targetAmount: '10492' }, bound)).toBe(false);
    expect(matchesBoundQuote({ ...paid, targetCurrency: 'USD' }, bound)).toBe(false);
    expect(matchesBoundQuote({}, bound)).toBe(false);
  });

  it('P2 a quote for another amount, currency or target is named as a mismatch', () => {
    expect(quoteMismatch(quote, claim)).toBeNull();
    expect(quoteMismatch({ ...quote, sourceAmount: '1234568' }, claim)).toMatch(/1234568/);
    expect(quoteMismatch({ ...quote, sourceCurrency: 'INR' }, claim)).toMatch(/INR/);
    expect(quoteMismatch({ ...quote, targetAmount: '10494' }, claim)).toMatch(/10494/);
  });

  it('P2 a quote with anything but canonical strings and finite times is refused', () => {
    expect(quoteMismatch({ ...quote, ratePaisePerUsdc: '08500' }, claim)).not.toBeNull();
    expect(quoteMismatch({ ...quote, ratePaisePerUsdc: '85.0' }, claim)).not.toBeNull();
    expect(
      quoteMismatch({ ...quote, ratePaisePerUsdc: '9223372036854775808' }, claim),
    ).not.toBeNull();
    expect(quoteMismatch({ ...quote, targetAmount: '010493' }, claim)).not.toBeNull();
    expect(quoteMismatch({ ...quote, expiresAt: Number.POSITIVE_INFINITY }, claim)).not.toBeNull();
    expect(quoteMismatch({ ...quote, createdAt: Number.NaN }, claim)).not.toBeNull();
    expect(quoteMismatch({ ...quote, targetCurrency: 'USD' }, claim)).toMatch(/USD/);
  });

  it('P2 a quote needs an id, a later expiry and a target the ledger can hold', () => {
    expect(quoteMismatch({ ...quote, id: '' }, claim)).not.toBeNull();
    expect(quoteMismatch({ ...quote, expiresAt: quote.createdAt }, claim)).not.toBeNull();
    const huge = { ...claim, amount: '9223372036854775807' };
    const rate = 2_000_000n;
    const target = String((BigInt(huge.amount) * rate) / 1_000_000n);
    const big = {
      ...quote,
      sourceAmount: huge.amount,
      ratePaisePerUsdc: String(rate),
      targetAmount: target,
    };
    expect(quoteMismatch(big, huge)).not.toBeNull();
  });

  it('P2 a quote that would deliver 0 paise is refused', () => {
    const dust = { ...claim, amount: '1' };
    const empty = { ...quote, sourceAmount: '1', targetAmount: '0' };
    expect(quoteMismatch(empty, dust)).not.toBeNull();
  });

  it('P3 rates are positive integer strings within a bigint column, compared without floats', () => {
    expect(isRateString('8469')).toBe(true);
    for (const bad of [8469, '84.69', '0', '-1', '1e4', '', undefined, '9223372036854775808']) {
      expect(isRateString(bad)).toBe(false);
    }
    // Past 2^53 the two values are one float; integers still tell them apart.
    expect(withinBand('9007199254740992', '9007199254740993', 0)).toBe(false);
  });

  it('the policy is the ADR 0014 one: 1 % band, 24 h hold', () => {
    expect(DEFAULT_QUOTE_POLICY).toEqual({
      policyId: 'partner-inr',
      policyVersion: 1,
      bandBps: 100,
      holdTtlMs: 86_400_000,
    });
  });
});

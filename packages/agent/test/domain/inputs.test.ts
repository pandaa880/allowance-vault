import { describe, expect, it } from 'vitest';
import { parseAmount } from '../../src/domain/amount.js';
import { parseModelAnswer } from '../../src/domain/model-answer.js';
import { parsePolicy } from '../../src/domain/policy.js';
import { parseRequest } from '../../src/domain/request.js';
import { EARLIER_ID, policy } from '../support/fixtures.js';

const messageRequest = (message: string) =>
  parseRequest({ kind: 'message', message, amount: '1', route: 'PARTNER' }).ok;

const withRate = (paisePerUsdc: string) =>
  parsePolicy(policy({ rate: { paisePerUsdc, setAt: 0 } })).ok;

describe('inputs', () => {
  it.each(['1', '9223372036854775807', '9007199254740993'])('I1 amount %s is exact', (text) => {
    expect(parseAmount(text)).toEqual({ ok: true, value: BigInt(text) });
  });

  it.each(['0', '00100', '-1', '1.0', '1e6', ' 1', '1 ', '1\n', '١٠٠', '', '9223372036854775808'])(
    'I2 amount %j is rejected',
    (text) => {
      expect(parseAmount(text).ok).toBe(false);
      expect(
        parseRequest({ kind: 'message', message: 'hi', amount: text, route: 'PARTNER' }).ok,
      ).toBe(false);
    },
  );

  it('I3 blank and over-long messages are rejected, 500 astral code points accepted', () => {
    expect(messageRequest('')).toBe(false);
    expect(messageRequest('  \n\t ')).toBe(false);
    expect(messageRequest('a'.repeat(501))).toBe(false);
    expect(messageRequest('a'.repeat(500))).toBe(true);
    expect(messageRequest('𐒠'.repeat(500))).toBe(true);
    expect(messageRequest('𐒠'.repeat(501))).toBe(false);
  });

  it.each([{ message: 'hi' }, { route: 'PARTNER' }, { recipient: 'aarav' }])(
    'I3 a repeat carrying %j is rejected',
    (extra) => {
      const base = { kind: 'repeat', paymentId: EARLIER_ID, amount: '1' };
      expect(parseRequest(base).ok).toBe(true);
      expect(parseRequest({ ...base, ...extra }).ok).toBe(false);
    },
  );

  it.each(['send \uD800 money', 'send \uDC00', 'send \uDC00\uD800'])(
    'K2 a lone surrogate (%j) is rejected',
    (message) => {
      const base = { kind: 'message', message: 'send 😀', amount: '1', route: 'PARTNER' };
      expect(parseRequest(base).ok).toBe(true);
      expect(parseRequest({ ...base, message }).ok).toBe(false);
    },
  );

  const valid = { intent: 'payout_request', recipient: 'a', risk: 'none', confidence: 'high' };

  it('I4 a complete model answer is accepted', () => {
    expect(parseModelAnswer(valid)).toEqual({ ok: true, value: valid });
  });

  it.each([
    ['extra field', { ...valid, note: 'x' }],
    ['missing field', { intent: 'question', recipient: 'a', risk: 'none' }],
    ['amount field', { ...valid, amount: '5' }],
    ['unknown enum', { ...valid, confidence: 'certain' }],
    ['a string', 'payout_request'],
    ['null', null],
    ['an array', [valid]],
  ])('I4 model answer with %s is invalid', (_name, input) => {
    expect(parseModelAnswer(input)).toEqual({ ok: false, error: { kind: 'ModelFailure' } });
  });

  it.each(['0', '-1', '84.5', '0084', '999', '100001', '1000000', ''])(
    'I5 rate %j makes the policy invalid',
    (rate) => {
      expect(withRate(rate)).toBe(false);
    },
  );

  it.each(['1000', '8450', '100000'])('I5 rate %s is within the bounds', (rate) => {
    expect(withRate(rate)).toBe(true);
  });

  it('I5 a policy cannot enable the wallet route yet', () => {
    expect(parsePolicy({ ...policy(), enabledRoutes: ['WALLET'] }).ok).toBe(false);
  });
});

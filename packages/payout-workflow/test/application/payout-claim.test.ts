import { MAX_AMOUNT } from '@allowance-vault/ledger';
import { describe, expect, it } from 'vitest';
import {
  InvalidPayoutClaim,
  claimRecordOf,
  parsePayoutClaim,
} from '../../src/application/payout-claim.js';

const valid = {
  claimId: '0b9d6c1e-4f3a-4a8e-9a51-1f2e3d4c5b6a',
  scope: 'period-1',
  currency: 'USDC',
  amount: '1234567',
};

describe('parsePayoutClaim', () => {
  it('accepts a claim the ledger accepts, up to the ledger maximum', () => {
    expect(parsePayoutClaim(valid)).toEqual(valid);
    expect(parsePayoutClaim({ ...valid, amount: MAX_AMOUNT.toString() }).amount).toBe(
      MAX_AMOUNT.toString(),
    );
    expect(claimRecordOf(valid).amount).toBe(1_234_567n);
  });

  it.each([
    ['an amount above the ledger maximum', { amount: (MAX_AMOUNT + 1n).toString() }],
    ['a zero amount', { amount: '0' }],
    ['a non-numeric amount', { amount: '12abc' }],
    ['a fractional amount', { amount: '1.5' }],
    ['a scope with a slash', { scope: 'period/1' }],
    ['an empty scope', { scope: '' }],
    ['an unknown currency', { currency: 'EUR' }],
    ['a claim id that is not a uuid', { claimId: 'claim-1' }],
    ['an extra field', { memo: 'x' }],
  ])('refuses %s at the edge, before any workflow starts', (_what, patch) => {
    expect(() => parsePayoutClaim({ ...valid, ...patch })).toThrow(InvalidPayoutClaim);
  });
});

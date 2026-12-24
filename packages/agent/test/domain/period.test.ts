import { describe, expect, it } from 'vitest';
import { isSenderId, PERIOD_MS, periodAt, scopeOf } from '../../src/domain/period.js';

describe('periods', () => {
  const anchor = 1_800_000_000_123;

  it('F2 a period starts exactly 30 days after the last one', () => {
    expect(periodAt(anchor, anchor)).toBe('p0');
    expect(periodAt(anchor + PERIOD_MS - 1, anchor)).toBe('p0');
    expect(periodAt(anchor + PERIOD_MS, anchor)).toBe('p1');
    expect(periodAt(anchor + 2 * PERIOD_MS, anchor)).toBe('p2');
  });

  it('accepts only sender ids whose scope the ledger can hold', () => {
    expect(isSenderId('x'.repeat(120))).toBe(true);
    expect(scopeOf('x'.repeat(120), 'p999999')).toHaveLength(128);
    expect(isSenderId('x'.repeat(121))).toBe(false);
    expect(isSenderId('a b')).toBe(false);
  });
});

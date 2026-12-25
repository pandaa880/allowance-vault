import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { computeUnitLimit, priorityFeeLamports, unitPrice } from '../src/landing/fees.js';

const U64_MAX = 2n ** 64n - 1n;

describe('the compute unit limit', () => {
  it('adds the margin, rounding up', () => {
    expect(computeUnitLimit(1001n, 20)).toBe(1202);
    expect(computeUnitLimit(1000n, 0)).toBe(1000);
  });

  it('never exceeds what a transaction may use', () => {
    expect(computeUnitLimit(1_399_999n, 20)).toBe(1_400_000);
  });

  it.each([-1, 1.5])('refuses a margin of %s percent', (margin) => {
    expect(() => computeUnitLimit(1000n, margin)).toThrow(RangeError);
  });
});

describe('the price per compute unit', () => {
  it('takes the upper quartile of the recent fees', () => {
    expect(unitPrice([40n, 10n, 30n, 20n, 50n], 1000, 1_000_000n)).toBe(40n);
  });

  it('is zero when there are no recent fees', () => {
    expect(unitPrice([], 200_000, 5000n)).toBe(0n);
  });

  it('is cut to the cap when a recent fee is huge', () => {
    const price = unitPrice([U64_MAX], 200_000, 10_000n);

    expect(price).toBe(50_000n);
    expect(priorityFeeLamports(price, 200_000)).toBe(10_000n);
  });

  it('is zero when the cap is zero', () => {
    expect(unitPrice([1000n], 200_000, 0n)).toBe(0n);
  });

  it('refuses a negative cap', () => {
    expect(() => unitPrice([1n], 200_000, -1n)).toThrow(RangeError);
  });

  it('never costs more than the cap and always fits in a u64', () => {
    fc.assert(
      fc.property(
        fc.array(fc.bigInt({ min: 0n, max: U64_MAX }), { maxLength: 150 }),
        fc.integer({ min: 1, max: 1_400_000 }),
        fc.bigInt({ min: 0n, max: U64_MAX }),
        (fees, limit, cap) => {
          const price = unitPrice(fees, limit, cap);

          expect(price).toBeGreaterThanOrEqual(0n);
          expect(price).toBeLessThanOrEqual(U64_MAX);
          expect(priorityFeeLamports(price, limit)).toBeLessThanOrEqual(cap);
        },
      ),
    );
  });
});

describe('values that would give a bad price', () => {
  it.each([0n, -1n])('refuses %s simulated units', (units) => {
    expect(() => computeUnitLimit(units, 20)).toThrow(RangeError);
  });

  it.each([0, -1, 1.5, 2 ** 32, Number.NaN])('refuses a unit limit of %s', (limit) => {
    expect(() => unitPrice([1n], limit, 100n)).toThrow(RangeError);
  });

  it('refuses a negative recent fee', () => {
    expect(() => unitPrice([5n, -1n], 1000, 100n)).toThrow(RangeError);
  });
});

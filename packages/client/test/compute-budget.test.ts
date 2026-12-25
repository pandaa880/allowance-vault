import { describe, expect, it } from 'vitest';
import {
  getComputeUnitLimitInstruction,
  getComputeUnitPriceInstruction,
} from '../src/landing/compute-budget.js';

const PROGRAM = 'ComputeBudget111111111111111111111111111111';

describe('compute budget instructions', () => {
  it('encodes the unit limit as tag 2 and a little-endian u32', () => {
    const instruction = getComputeUnitLimitInstruction(200_000);

    expect(instruction.programAddress).toBe(PROGRAM);
    expect([...instruction.data]).toEqual([2, 0x40, 0x0d, 0x03, 0x00]);
    expect(instruction).not.toHaveProperty('accounts');
  });

  it('encodes the unit price as tag 3 and a little-endian u64', () => {
    const instruction = getComputeUnitPriceInstruction(0x0102030405060708n);

    expect(instruction.programAddress).toBe(PROGRAM);
    expect([...instruction.data]).toEqual([3, 8, 7, 6, 5, 4, 3, 2, 1]);
  });

  it('refuses values that do not fit', () => {
    expect(() => getComputeUnitLimitInstruction(2 ** 32)).toThrow(/range/);
    expect(() => getComputeUnitPriceInstruction(2n ** 64n)).toThrow(/range/);
    expect(() => getComputeUnitLimitInstruction(1.5)).toThrow(RangeError);
  });
});

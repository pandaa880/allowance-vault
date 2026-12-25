import { describe, expect, it } from 'vitest';
import { periodCap, periodIndexAt } from '../../src/domain/period.js';
import { created, event, LENGTH, newAddress, START } from '../support/history.js';

const allowance = newAddress();
const PERIOD = 2n;
const BEGINS = START + PERIOD * LENGTH;
const change = (name: 'LimitsApplied' | 'RulesTightened' | 'TighteningUndone') => {
  return (cap: bigint, time: bigint) => event(allowance, name, { cap, time });
};
const applied = change('LimitsApplied');
const tightened = change('RulesTightened');
const undone = change('TighteningUndone');
const capOf = (...events: ReturnType<typeof applied>[]) =>
  periodCap([created(allowance, 500n), ...events], PERIOD);

describe('periodCap', () => {
  it('is the cap of the creation when nothing changed it', () => {
    expect(capOf()).toBe(500n);
  });

  it('takes a raise made in the period', () => {
    expect(capOf(applied(900n, BEGINS + 5n))).toBe(900n);
  });

  it('keeps the old cap when it was lowered in the period', () => {
    expect(capOf(tightened(100n, BEGINS + 5n))).toBe(500n);
  });

  it('forgets a cap replaced before the period', () => {
    expect(capOf(tightened(100n, BEGINS - 5n))).toBe(100n);
    expect(capOf(applied(900n, BEGINS - 9n), tightened(100n, BEGINS - 5n))).toBe(100n);
  });

  it('takes what an undo in the period restored', () => {
    expect(capOf(tightened(100n, BEGINS - 5n), undone(500n, BEGINS + 5n))).toBe(500n);
  });

  it('takes what an undo before the period restored', () => {
    expect(capOf(tightened(100n, BEGINS - 9n), undone(500n, BEGINS - 5n))).toBe(500n);
  });

  it('counts both sides of a change made exactly at the start', () => {
    expect(capOf(tightened(100n, BEGINS))).toBe(500n);
    expect(capOf(applied(900n, BEGINS))).toBe(900n);
  });

  it('counts every change of the latest second before the period', () => {
    expect(capOf(applied(900n, BEGINS - 5n), tightened(100n, BEGINS - 5n))).toBe(900n);
  });

  it('counts an allowance created after the period began', () => {
    expect(periodCap([created(allowance, 500n, BEGINS + 10n)], PERIOD)).toBe(500n);
  });

  it('knows nothing without the creation', () => {
    expect(periodCap([applied(900n, BEGINS)], PERIOD)).toBeNull();
  });
});

describe('periodIndexAt', () => {
  it('opens a period at its first second', () => {
    expect(periodIndexAt(BEGINS - 1n, START, LENGTH)).toBe(1n);
    expect(periodIndexAt(BEGINS, START, LENGTH)).toBe(2n);
  });
});

import { describe, expect, it } from 'vitest';
import { runReconciliation } from '../../src/application/run-reconciliation.js';

const NOW = 1_000_000;

const run = (from: number, to: number, safetyMarginMs?: number) =>
  runReconciliation(
    {
      source: { statement: async () => [] },
      ledger: { claimFacts: async () => [] },
      now: () => NOW,
    },
    { from, to },
    safetyMarginMs === undefined ? {} : { safetyMarginMs },
  );

describe('runReconciliation window', () => {
  it('R6 accepts a window that ended a safety margin ago, 60 s by default', async () => {
    await expect(run(0, NOW - 60_000)).resolves.toMatchObject({ clean: true });
    await expect(run(0, NOW - 59_999)).rejects.toThrow('window is not closed');
    await expect(run(0, NOW, 0)).resolves.toMatchObject({ clean: true });
  });

  it.each([
    ['from after to', 2, 1, 'from must not be after to'],
    ['a negative bound', -1, 1, 'from'],
    ['a fraction', 0.5, 1, 'from'],
    ['a bound past the last valid date', 0, 8_640_000_000_000_001, 'to'],
  ])('R6 refuses %s', async (_name, from, to, message) => {
    await expect(run(from, to)).rejects.toThrow(message);
  });
});

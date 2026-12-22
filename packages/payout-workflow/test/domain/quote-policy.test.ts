import { describe, expect, it } from 'vitest';
import { DEFAULT_QUOTE_POLICY, type QuotePolicy } from '../../src/domain/fx.js';
import { createPayoutWorker, type PayoutWorkerOptions } from '../../src/infrastructure/temporal.js';

/** Only the policy matters: a bad one is refused before anything else is touched. */
const workerWith = (quotePolicy: QuotePolicy) => {
  const options: Partial<PayoutWorkerOptions> = { quotePolicy };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- nothing else is reached
  return createPayoutWorker(options as PayoutWorkerOptions);
};

describe('quote policy at worker construction', () => {
  it.each([
    ['a negative band', { bandBps: -1 }],
    ['a band over 100 %', { bandBps: 10_001 }],
    ['a fractional band', { bandBps: 0.5 }],
    ['a zero hold', { holdTtlMs: 0 }],
    ['an endless hold', { holdTtlMs: Number.POSITIVE_INFINITY }],
    ['no id', { policyId: '' }],
    ['no version', { policyVersion: Number.NaN }],
  ])('refuses %s', async (_name, bad) => {
    await expect(workerWith({ ...DEFAULT_QUOTE_POLICY, ...bad })).rejects.toThrow(
      /invalid quote policy/,
    );
  });
});

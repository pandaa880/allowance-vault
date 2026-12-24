import { err } from '@allowance-vault/ledger';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CONFIDENCES, INTENTS, RISKS, type ModelResult } from '../../src/domain/model-answer.js';
import { policyHash } from '../../src/domain/policy-hash.js';
import type { Policy } from '../../src/domain/policy.js';
import { DENY_REASONS, type Verdict } from '../../src/domain/reasons.js';
import { answer, claim, EARLIER_ID, policy, repeat, request, run } from '../support/fixtures.js';

const amounts = fc.bigInt({ min: 1n, max: 5000n });
const modelResults: fc.Arbitrary<ModelResult> = fc.oneof(
  fc.constant(err({ kind: 'ModelFailure' as const })),
  fc
    .record({
      intent: fc.constantFrom(...INTENTS),
      recipient: fc.constantFrom('aarav', 'priya', 'none', 'stranger'),
      risk: fc.constantFrom(...RISKS),
      confidence: fc.constantFrom(...CONFIDENCES),
    })
    .map((value) => answer(value)),
);
const statuses = [null, 'reserved', 'paid', 'settled', 'failed', 'reversed'] as const;
const claims = fc
  .array(
    fc.record({
      amount: amounts,
      status: fc.constantFrom(...statuses),
      hasReserve: fc.boolean(),
      reversed: fc.boolean(),
    }),
    { maxLength: 3 },
  )
  // Distinct ids; the first is the one a repeat request names.
  .map((rows) => rows.map((row, i) => claim({ ...row, claimId: i ? `other-${i}` : EARLIER_ID })));
const scenarios = fc.record({
  request: fc.oneof(
    amounts.map((amount) => request({ amount })),
    amounts.map((amount) => repeat(amount)),
    amounts.map((amount) => request({ amount, route: 'WALLET' })),
  ),
  model: modelResults,
  facts: fc.record({ claims, unusedCap: fc.bigInt({ min: 0n, max: 5000n }) }),
  policy: fc.constantFrom<Partial<Policy>>({}, { rate: null }),
});

const STRICTNESS: Record<Verdict, number> = { auto: 0, needs_approval: 1, deny: 2 };

describe('properties', () => {
  it('Q1 a model failure or deny reason never yields auto or needs_approval', () => {
    fc.assert(
      fc.property(scenarios, (scenario) => {
        const result = run(scenario);
        const failed = scenario.request.kind === 'message' && !scenario.model.ok;
        const denied = result.reasons.some((reason) =>
          (DENY_REASONS as readonly string[]).includes(reason),
        );
        expect(failed || denied ? result.verdict : 'deny').toBe('deny');
      }),
    );
  });

  it('Q2 worse confidence or any risk never loosens a verdict', () => {
    fc.assert(
      fc.property(
        scenarios,
        fc.constantFrom(...CONFIDENCES),
        fc.constantFrom(...RISKS),
        (scenario, confidence, risk) => {
          const { model } = scenario;
          if (!model.ok) return;
          const worse = {
            ...model.value,
            risk: risk === 'none' ? model.value.risk : risk,
            confidence:
              CONFIDENCES.indexOf(confidence) < CONFIDENCES.indexOf(model.value.confidence)
                ? confidence
                : model.value.confidence,
          };
          const before = run(scenario).verdict;
          const after = run({ ...scenario, model: answer(worse) }).verdict;
          expect(STRICTNESS[after]).toBeGreaterThanOrEqual(STRICTNESS[before]);
        },
      ),
    );
  });

  it('K4 only a denial carries a deny reason, and auto has no reasons', () => {
    fc.assert(
      fc.property(scenarios, (scenario) => {
        const { verdict, reasons } = run(scenario);
        const denies = reasons.filter((r) => (DENY_REASONS as readonly string[]).includes(r));
        expect({ verdict, stray: verdict === 'deny' ? [] : denies }).toEqual({
          verdict,
          stray: [],
        });
        expect(verdict === 'auto' ? reasons : []).toEqual([]);
      }),
    );
  });

  it("Q3 the result's amount always equals the request's amount", () => {
    fc.assert(
      fc.property(scenarios, (scenario) => {
        expect(run(scenario).amount).toBe(scenario.request.amount);
      }),
    );
  });

  const changes: Record<keyof Policy, Partial<Policy>[]> = {
    perPayoutLimit: [{ perPayoutLimit: 1001n }],
    perRecipientPeriodLimit: [{ perRecipientPeriodLimit: 2001n }],
    duplicateWindowMs: [{ duplicateWindowMs: 1 }],
    rateTtlMs: [{ rateTtlMs: 1 }],
    enabledRoutes: [{ enabledRoutes: [] }],
    rate: [
      { rate: null },
      { rate: { paisePerUsdc: '8451', setAt: policy().rate?.setAt ?? 0 } },
      { rate: { paisePerUsdc: '8450', setAt: 0 } },
    ],
  };

  it.each(Object.values(changes).flat())('Q4 the policy hash changes with %o', (change) => {
    expect(policyHash(policy(change))).not.toBe(policyHash(policy()));
  });

  it('Q4 the policy hash ignores key order', () => {
    const base = policy();
    const keys = Object.keys(base).filter((key): key is keyof Policy => key in base);
    const rate = base.rate && { setAt: base.rate.setAt, paisePerUsdc: base.rate.paisePerUsdc };
    fc.assert(
      fc.property(fc.shuffledSubarray(keys, { minLength: keys.length }), (order) => {
        const reordered = policy();
        for (const key of order) delete (reordered as Partial<Policy>)[key];
        for (const key of order) Object.assign(reordered, { [key]: base[key] });
        expect(policyHash(reordered)).toBe(policyHash(base));
        expect(policyHash({ ...reordered, rate })).toBe(policyHash(base));
      }),
    );
  });
});

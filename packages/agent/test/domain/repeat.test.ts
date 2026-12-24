import { describe, expect, it } from 'vitest';
import { earlyDeny } from '../../src/domain/gate.js';
import {
  AARAV,
  answer,
  claim,
  facts,
  member,
  NOW,
  outcome,
  policy,
  PRIYA,
  repeat,
  run,
} from '../support/fixtures.js';

const invalid = { verdict: 'deny', reasons: ['repeat_source_invalid'] };

describe('repeat a past payment', () => {
  it('R1 a paid, unreversed payment within limits is auto without model or name check', () => {
    const result = run({ request: repeat(), model: null });
    expect(outcome(result)).toEqual({ verdict: 'auto', reasons: [] });
    expect(result).toMatchObject({ route: 'PARTNER', recipient: { id: AARAV.id, name: 'Aarav' } });
    expect(earlyDeny(repeat(), facts(), policy(), NOW)).toBeNull();
  });

  it('R1 a model answer is ignored', () => {
    const model = answer({ intent: 'question', recipient: PRIYA.id, confidence: 'low' });
    expect(outcome(run({ request: repeat(), model }))).toEqual({ verdict: 'auto', reasons: [] });
  });

  it.each([
    ['missing', []],
    ['not paid', [claim({ status: 'reserved' })]],
    ['failed', [claim({ status: 'failed' })]],
    ['permitted only', [claim({ status: null })]],
    ['reversed', [claim({ reversed: true })]],
  ])('R2 copied payment %s', (_name, claims) => {
    const result = run({ request: repeat(), model: null, facts: { claims } });
    expect(result.verdict).toBe('deny');
    expect(result.reasons).toContain('repeat_source_invalid');
    expect(result).toMatchObject({ recipient: null, route: null });
    expect(earlyDeny(repeat(), facts({ claims }), policy(), NOW)).toMatchObject(invalid);
  });

  it('R2 recipient removed', () => {
    const members = [member(AARAV.id, 'Aarav', { removed: true }), PRIYA];
    const unknown = { verdict: 'deny', reasons: ['unknown_recipient'] };
    expect(outcome(run({ request: repeat(), facts: { members } }))).toEqual(unknown);
    expect(earlyDeny(repeat(), facts({ members }), policy(), NOW)).toMatchObject(unknown);
  });

  it('R2 the route is copied from the source, never changed to partner', () => {
    const claims = [claim({ route: 'WALLET' })];
    expect(run({ request: repeat(), facts: { claims } })).toMatchObject({
      route: 'WALLET',
      reasons: ['route_not_available'],
    });
  });

  it('R2 every other rule still applies', () => {
    const result = run({
      request: repeat(1001n),
      policy: { rate: null },
      facts: { unusedCap: 0n },
    });
    expect(result.reasons).toEqual(['no_current_rate', 'over_cap', 'over_payout_limit']);
  });

  it('R3 a recent identical repeat is a duplicate', () => {
    const claims = [claim({ amount: 100n, permittedAt: NOW - 1000 })];
    expect(outcome(run({ request: repeat(), facts: { claims } }))).toEqual({
      verdict: 'needs_approval',
      reasons: ['duplicate'],
    });
  });
});

describe('the early check on a repeat', () => {
  it.each([
    ['route_not_available', { claims: [claim({ route: 'WALLET' })] }, {}],
    ['no_current_rate', {}, { rate: null }],
    ['no_current_rate', {}, { rate: { paisePerUsdc: '8450', setAt: NOW + 1 } }],
    ['over_cap', { unusedCap: 99n }, {}],
  ])('D8 denies with %s before any model call', (reason, factsExtra, policyExtra) => {
    const result = earlyDeny(repeat(), facts(factsExtra), policy(policyExtra), NOW);
    expect(result).toMatchObject({ verdict: 'deny', reasons: [reason] });
  });
});

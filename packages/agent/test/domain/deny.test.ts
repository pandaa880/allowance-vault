import { err } from '@allowance-vault/ledger';
import { describe, expect, it } from 'vitest';
import { earlyDeny } from '../../src/domain/gate.js';
import {
  answer,
  DAY,
  facts,
  member,
  NOW,
  outcome,
  policy,
  PRIYA,
  AARAV,
  request,
  run,
} from '../support/fixtures.js';

const deny = (...reasons: string[]) => ({ verdict: 'deny', reasons });
const failure = err({ kind: 'ModelFailure' as const });

const aged = (age: number) =>
  outcome(run({ policy: { rate: { paisePerUsdc: '8450', setAt: NOW - age } } }));

const early = (extra: Parameters<typeof request>[0], rate = policy().rate, cap = 1000n) =>
  earlyDeny(request(extra), facts({ unusedCap: cap }), policy({ rate }), NOW);

describe('deny', () => {
  it('base case is auto', () => {
    expect(outcome(run())).toEqual({ verdict: 'auto', reasons: [] });
  });

  it.each(['change_limit', 'question', 'other'] as const)('D1 intent %s', (intent) => {
    expect(outcome(run({ model: answer({ intent }) }))).toEqual(deny('not_a_payout_request'));
  });

  it.each(['none', 'stranger'])('D2 recipient %s', (recipient) => {
    expect(outcome(run({ model: answer({ recipient }) }))).toEqual(deny('unknown_recipient'));
  });

  it('D2 a removed member', () => {
    const members = [member(AARAV.id, 'Aarav', { removed: true }), PRIYA];
    expect(outcome(run({ facts: { members } }))).toEqual(deny('unknown_recipient'));
  });

  it('D3 wallet route', () => {
    expect(outcome(run({ request: request({ route: 'WALLET' }) }))).toEqual(
      deny('route_not_available'),
    );
  });

  it('D4 no rate', () => {
    expect(outcome(run({ policy: { rate: null } }))).toEqual(deny('no_current_rate'));
  });

  it('D4 a rate exactly 30 days old passes, 1 ms older does not', () => {
    expect(aged(30 * DAY)).toEqual({ verdict: 'auto', reasons: [] });
    expect(aged(30 * DAY + 1)).toEqual(deny('no_current_rate'));
  });

  it('D5 one unit over the unused cap is denied, equal passes', () => {
    expect(outcome(run({ facts: { unusedCap: 100n } }))).toEqual({ verdict: 'auto', reasons: [] });
    expect(outcome(run({ facts: { unusedCap: 99n } }))).toEqual(deny('over_cap'));
  });

  it('D6 model failure', () => {
    expect(outcome(run({ model: failure }))).toEqual(deny('model_failure'));
    expect(outcome(run({ model: null }))).toEqual(deny('model_failure'));
  });

  it('D6 model failure is reported whatever else is true', () => {
    const result = run({
      model: failure,
      request: request({ route: 'WALLET', amount: 5000n }),
      facts: { unusedCap: 0n },
    });
    expect(outcome(result)).toEqual(
      deny('model_failure', 'over_cap', 'over_payout_limit', 'route_not_available'),
    );
  });

  it('D7 deny wins and all reasons are collected, sorted', () => {
    const result = run({
      model: answer({ intent: 'question', risk: 'other', confidence: 'low' }),
      request: request({ message: 'hello', amount: 5000n }),
      facts: { claims: [], unusedCap: 0n },
      policy: { rate: null },
    });
    expect(outcome(result)).toEqual(
      deny(
        'low_confidence',
        'model_risk',
        'name_check_failed',
        'no_current_rate',
        'no_earlier_payout',
        'not_a_payout_request',
        'over_cap',
        'over_payout_limit',
        'over_recipient_limit',
      ),
    );
  });

  it('D8 early check gives route, rate and cap denials with no model answer', () => {
    expect(early({})).toBeNull();
    expect(early({ route: 'WALLET' })?.reasons).toEqual(['route_not_available']);
    expect(early({}, null)?.reasons).toEqual(['no_current_rate']);
    expect(early({}, policy().rate, 99n)?.reasons).toEqual(['over_cap']);
    expect(early({}, null, 99n)).toMatchObject(deny('no_current_rate', 'over_cap'));
  });
});

import { describe, expect, it } from 'vitest';
import { approvalOutcome } from '../../src/domain/approval.js';
import { AARAV, answer, claim, member, NOW, PRIYA, request, run } from '../support/fixtures.js';

const unsure = answer({ confidence: 'low' });
const seen = run({ model: unsure });

describe('approval outcome', () => {
  it('P1 a re-run that denies is denied', () => {
    const fresh = run({ model: unsure, facts: { unusedCap: 0n } });
    expect(approvalOutcome(seen, fresh)).toBe('denied');
  });

  it('P1 a denial seen is never permitted', () => {
    const denied = run({ facts: { unusedCap: 0n } });
    expect(approvalOutcome(denied, run())).toBe('denied');
  });

  it('P2 nothing changed is permitted', () => {
    expect(approvalOutcome(seen, run({ model: unsure }))).toBe('permitted');
  });

  it('P2 a re-run saying auto is permitted when nothing else changed', () => {
    const fresh = run();
    expect(fresh.verdict).toBe('auto');
    expect(approvalOutcome(seen, fresh)).toBe('permitted');
  });

  const renamed = { members: [member(AARAV.id, 'Arav', { aliases: ['Aarav'] }), PRIYA] };

  it.each([
    ['new reason', run({ model: answer({ confidence: 'low', risk: 'other' }) })],
    ['new period', run({ facts: { period: '2027-02' } })],
    ['new policy hash', run({ policy: { perPayoutLimit: 999n } })],
    ['new rate', run({ policy: { rate: { paisePerUsdc: '8451', setAt: NOW } } })],
    ['new recipient name', run({ facts: renamed })],
    ['new recipient', run({ model: answer({ recipient: PRIYA.id }) })],
    ['new amount', run({ request: request({ amount: 101n }) })],
  ])('P3 %s waits for approval again, even when the re-run is auto', (_name, fresh) => {
    expect(approvalOutcome(seen, fresh)).toBe('awaiting_approval');
  });

  it('P4 a reason that disappeared is permitted', () => {
    const two = run({ model: unsure, facts: { claims: [] } });
    expect(two.reasons).toEqual(['low_confidence', 'no_earlier_payout']);
    const fresh = run({ model: unsure, facts: { claims: [claim()] } });
    expect(approvalOutcome(two, fresh)).toBe('permitted');
  });
});

describe('approval of a changed route', () => {
  it('P3 a different route alone waits for approval again', () => {
    expect(approvalOutcome(seen, { ...seen, route: 'WALLET' })).toBe('awaiting_approval');
  });
});

describe('approval of a changed recipient id', () => {
  it('P3 another member with the same name waits for approval again', () => {
    const recipient = { id: 'someone-else', name: 'Aarav' };
    expect(approvalOutcome(seen, { ...seen, recipient })).toBe('awaiting_approval');
  });
});

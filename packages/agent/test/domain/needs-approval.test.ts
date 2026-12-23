import { describe, expect, it } from 'vitest';
import { answer, claim, current, DAY, NOW, outcome, request, run } from '../support/fixtures.js';

const auto = { verdict: 'auto', reasons: [] };
const ask = (reason: string) => ({ verdict: 'needs_approval', reasons: [reason] });

const paidThisPeriod = (amount: bigint) =>
  outcome(run({ facts: { claims: [claim(), current({ amount })] } }));

const permitted = (age: number) =>
  outcome(run({ facts: { claims: [claim({ amount: 100n, permittedAt: NOW - age })] } }));

describe('needs approval', () => {
  it('A1 one unit over the per-payout limit asks, equal is auto', () => {
    expect(outcome(run({ request: request({ amount: 1000n }) }))).toEqual(auto);
    expect(outcome(run({ request: request({ amount: 1001n }) }))).toEqual(ask('over_payout_limit'));
  });

  it('A2 one unit over the recipient total for the period asks, equal is auto', () => {
    expect(paidThisPeriod(1900n)).toEqual(auto);
    expect(paidThisPeriod(1901n)).toEqual(ask('over_recipient_limit'));
  });

  it.each(['duplicate', 'unusual_amount', 'unusual_recipient', 'other'] as const)(
    'A3 risk %s',
    (risk) => {
      expect(outcome(run({ model: answer({ risk }) }))).toEqual(ask('model_risk'));
    },
  );

  it.each(['low', 'medium'] as const)('A3 confidence %s', (confidence) => {
    expect(outcome(run({ model: answer({ confidence }) }))).toEqual(ask('low_confidence'));
  });

  it.each([
    ['none at all', []],
    ['failed', [claim({ status: 'failed' })]],
    ['reversed status', [claim({ status: 'reversed', reversed: true })]],
    ['settled then reversed', [claim({ reversed: true })]],
    ['in progress', [claim({ status: 'reserved' })]],
    ['on fx hold', [claim({ status: 'fx_hold' })]],
    ['unknown', [claim({ status: 'payout_unknown' })]],
    ['permitted only', [claim({ status: null, hasReserve: false })]],
    ['paid to someone else', [claim({ recipientId: 'priya' })]],
  ])('A4 no earlier paid payout: %s', (_name, claims) => {
    expect(outcome(run({ facts: { claims } }))).toEqual(ask('no_earlier_payout'));
  });

  it.each(['paid', 'settled'] as const)('A4 an earlier %s payout is enough', (status) => {
    expect(outcome(run({ facts: { claims: [claim({ status })] } }))).toEqual(auto);
  });

  it('A5 same recipient and amount within 24 h is a duplicate, 1 ms later is not', () => {
    expect(permitted(0)).toEqual(ask('duplicate'));
    expect(permitted(DAY)).toEqual(ask('duplicate'));
    expect(permitted(DAY + 1)).toEqual(auto);
  });

  it('A5 another amount or another recipient is not a duplicate', () => {
    const claims = [
      claim(),
      current({ amount: 101n, permittedAt: NOW }),
      current({ claimId: 'x', recipientId: 'priya', amount: 100n, permittedAt: NOW }),
    ];
    expect(outcome(run({ facts: { claims } }))).toEqual(auto);
  });
});

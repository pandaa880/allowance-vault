import { err, ok, type Payout, type SubmitError } from '@allowance-vault/mock-partner';
import { describe, expect, it } from 'vitest';
import { answerToEnquiry, answerToSubmit } from '../../src/domain/partner-answers.js';
import {
  isStuck,
  nextStep,
  payoutKeys,
  type PartnerAnswer,
  type PayoutClaim,
} from '../../src/domain/payout.js';

const claim: PayoutClaim = {
  claimId: '0b9d6c1e-4f3a-4a8e-9a51-1f2e3d4c5b6a',
  scope: 'period-1',
  currency: 'USDC',
  amount: '1234567',
};

const payout = (patch: Partial<Payout> = {}): Payout => ({
  id: 'po_1',
  amount: claim.amount,
  currency: claim.currency,
  reference: claim.claimId,
  status: 'paid',
  metadata: { claimId: claim.claimId },
  createdAt: 0,
  ...patch,
});

describe('nextStep', () => {
  const WINDOW = 1000;
  const cases: readonly [PartnerAnswer, number, string][] = [
    [{ kind: 'paid', payoutId: 'po_1' }, 0, 'settle'],
    [{ kind: 'failed', payoutId: 'po_1' }, 0, 'release'],
    [{ kind: 'pending' }, 5000, 'wait'],
    [{ kind: 'unknown', reason: 'Timeout' }, 5000, 'wait'],
    [{ kind: 'not_found' }, WINDOW - 1, 'wait'],
    [{ kind: 'not_found' }, WINDOW, 'resubmit'],
    [{ kind: 'needs_attention', reason: 'x' }, 0, 'stop'],
  ];
  it.each(cases)('%o after %i ms → %s', (answer, ms, step) => {
    expect(nextStep(answer, ms, WINDOW)).toBe(step);
  });

  it('an unknown outcome never leads to another pay call, however long it lasts', () => {
    expect(nextStep({ kind: 'unknown', reason: 'Timeout' }, Number.MAX_SAFE_INTEGER, 0)).toBe(
      'wait',
    );
  });
});

const submitReply = (status: Payout['status']) =>
  answerToSubmit(ok({ reference: claim.claimId, payoutId: 'po_1', status }));

describe('answerToSubmit', () => {
  it('maps a definite reply to paid, failed or pending', () => {
    expect(submitReply('paid')).toEqual({ kind: 'paid', payoutId: 'po_1' });
    expect(submitReply('failed')).toEqual({ kind: 'failed', payoutId: 'po_1' });
    expect(submitReply('pending')).toEqual({ kind: 'pending' });
    expect(submitReply('reversed').kind).toBe('needs_attention');
  });

  const unknowns: readonly SubmitError[] = [
    { kind: 'Timeout', message: 'aborted' },
    { kind: 'TransportError', message: 'socket hang up' },
    { kind: 'MalformedResponse', status: 201, message: 'bad json' },
    { kind: 'InProgress', retryAfterSeconds: 1, message: 'busy' },
    { kind: 'UnexpectedStatus', status: 503, code: null, message: 'down' },
  ];
  it.each(unknowns)('a timeout-like error ($kind) is unknown: money may have moved', (error) => {
    expect(answerToSubmit(err(error)).kind).toBe('unknown');
  });

  const final: readonly SubmitError[] = [
    { kind: 'IdempotencyConflict', message: 'other body' },
    { kind: 'ValidationError', message: 'bad amount' },
    { kind: 'UnexpectedStatus', status: 404, code: 'not_found', message: 'no route' },
  ];
  it.each(final)('a reply no retry can fix ($kind) needs attention', (error) => {
    expect(answerToSubmit(err(error)).kind).toBe('needs_attention');
  });
});

describe('answerToEnquiry', () => {
  it('reads the payout status under our reference', () => {
    expect(answerToEnquiry(ok(payout()), claim)).toEqual({ kind: 'paid', payoutId: 'po_1' });
    expect(answerToEnquiry(ok(payout({ status: 'pending' })), claim)).toEqual({ kind: 'pending' });
  });

  it('not found stays not_found (the workflow applies the window)', () => {
    const reply = err({ kind: 'NotFound', reference: claim.claimId, message: 'none' } as const);
    expect(answerToEnquiry(reply, claim)).toEqual({ kind: 'not_found' });
  });

  it('an enquiry that cannot reach the partner is unknown, never failed', () => {
    expect(answerToEnquiry(err({ kind: 'Timeout', message: 'aborted' }), claim).kind).toBe(
      'unknown',
    );
  });

  it('attack: a payout under our reference for another amount is not settled', () => {
    const answer = answerToEnquiry(ok(payout({ amount: '1234568' })), claim);
    expect(answer.kind).toBe('needs_attention');
  });

  it('attack: a payout under our reference in another currency is not settled', () => {
    const answer = answerToEnquiry(ok(payout({ currency: 'INR' })), claim);
    expect(answer.kind).toBe('needs_attention');
  });
});

describe('isStuck', () => {
  it('turns true exactly at the limit', () => {
    expect(isStuck(1000, 1999, 1000)).toBe(false);
    expect(isStuck(1000, 2000, 1000)).toBe(true);
  });
});

describe('payoutKeys', () => {
  it('settle keys differ per payout so a second payout cannot replay the first settle', () => {
    expect(payoutKeys.settle(claim.claimId, 'po_1')).not.toBe(
      payoutKeys.settle(claim.claimId, 'po_2'),
    );
  });
});

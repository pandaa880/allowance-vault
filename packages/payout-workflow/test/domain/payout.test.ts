import { err, ok, type Payout, type SubmitError } from '@allowance-vault/mock-partner';
import { describe, expect, it } from 'vitest';
import { answerToEnquiry, answerToSubmit } from '../../src/domain/partner-answers.js';
import {
  DEFAULT_TIMING,
  alreadyHandled,
  firstMove,
  isStuck,
  nextStep,
  payoutKeys,
  endingDelayMs,
  pollDelayMs,
  resolveTiming,
  reversalDelayMs,
  type PartnerAnswer,
  type PayContext,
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

const WINDOW = 1000;
const ctx = (patch: Partial<PayContext> = {}): PayContext => ({
  msSinceSubmit: 0,
  notFoundWindowMs: WINDOW,
  payoutSeen: false,
  payCalls: 1,
  maxPayCalls: 3,
  ...patch,
});

describe('nextStep', () => {
  const cases: readonly [PartnerAnswer, Partial<PayContext>, string][] = [
    [{ kind: 'paid', payoutId: 'po_1' }, {}, 'settle'],
    [{ kind: 'failed', payoutId: 'po_1' }, {}, 'release'],
    [{ kind: 'pending', payoutId: 'po_1' }, { msSinceSubmit: 5000 }, 'wait'],
    [{ kind: 'unknown', reason: 'Timeout' }, { msSinceSubmit: 5000 }, 'wait'],
    [{ kind: 'not_found' }, { msSinceSubmit: WINDOW - 1 }, 'wait'],
    [{ kind: 'not_found' }, { msSinceSubmit: WINDOW }, 'resubmit'],
    [{ kind: 'needs_attention', reason: 'x' }, {}, 'stop'],
  ];
  it.each(cases)('%o with %o → %s', (answer, patch, step) => {
    expect(nextStep(answer, ctx(patch))).toBe(step);
  });

  it('an unknown outcome never leads to another pay call, however long it lasts', () => {
    const answer: PartnerAnswer = { kind: 'unknown', reason: 'Timeout' };
    expect(nextStep(answer, ctx({ msSinceSubmit: Number.MAX_SAFE_INTEGER }))).toBe('wait');
  });

  it('once the partner named a payout, a later not_found is lag: never pay again', () => {
    expect(nextStep({ kind: 'not_found' }, ctx({ msSinceSubmit: WINDOW, payoutSeen: true }))).toBe(
      'wait',
    );
  });

  it('a spent pay-call budget stops for a human instead of paying again', () => {
    expect(nextStep({ kind: 'not_found' }, ctx({ msSinceSubmit: WINDOW, payCalls: 3 }))).toBe(
      'stop',
    );
  });
});

describe('where a run starts', () => {
  it('a claim already paid, settled, failed or reversed is never paid again', () => {
    expect(alreadyHandled({ state: 'paid', receiptVerified: false })).toBe(true);
    expect(alreadyHandled({ state: 'settled' })).toBe(true);
    expect(alreadyHandled({ state: 'failed', reason: 'partner_failed' })).toBe(true);
    expect(alreadyHandled({ state: 'reversed' })).toBe(true);
    expect(alreadyHandled({ state: 'payout_unknown' })).toBe(false);
  });

  it('only a reserve this run created on a requested claim pays straight away', () => {
    expect(firstMove({ state: 'requested' }, 'created')).toBe('pay');
    expect(firstMove({ state: 'requested' }, 'replayed')).toBe('enquire');
    expect(firstMove({ state: 'reserved' }, 'replayed')).toBe('enquire');
    expect(firstMove({ state: 'payout_unknown' }, 'replayed')).toBe('enquire');
  });
});

const submitReply = (status: Payout['status'], reference = claim.claimId) =>
  answerToSubmit(ok({ reference, payoutId: 'po_1', status }), claim);

describe('answerToSubmit', () => {
  it('maps a definite reply to paid, failed or pending, keeping the payout id', () => {
    expect(submitReply('paid')).toEqual({ kind: 'paid', payoutId: 'po_1' });
    expect(submitReply('failed')).toEqual({ kind: 'failed', payoutId: 'po_1' });
    expect(submitReply('pending')).toEqual({ kind: 'pending', payoutId: 'po_1' });
    // A reversed payout was paid: the reversal is booked separately (R9).
    expect(submitReply('reversed')).toEqual({ kind: 'paid', payoutId: 'po_1' });
  });

  it('attack: a reply for another reference needs attention', () => {
    expect(submitReply('paid', 'another-claim').kind).toBe('needs_attention');
  });

  const unknowns: readonly SubmitError[] = [
    { kind: 'Timeout', message: 'aborted' },
    { kind: 'TransportError', message: 'socket hang up' },
    { kind: 'MalformedResponse', status: 201, message: 'bad json' },
    { kind: 'InProgress', retryAfterSeconds: 1, message: 'busy' },
    { kind: 'UnexpectedStatus', status: 503, code: null, message: 'down' },
    { kind: 'UnexpectedStatus', status: 408, code: null, message: 'request timeout' },
    { kind: 'UnexpectedStatus', status: 429, code: null, message: 'slow down' },
  ];
  it.each(unknowns)('a no-answer-yet error ($kind) is unknown: money may have moved', (error) => {
    expect(answerToSubmit(err(error), claim).kind).toBe('unknown');
  });

  const final: readonly SubmitError[] = [
    { kind: 'IdempotencyConflict', message: 'other body' },
    { kind: 'ValidationError', message: 'bad amount' },
    { kind: 'UnexpectedStatus', status: 404, code: 'not_found', message: 'no route' },
  ];
  it.each(final)('a reply no retry can fix ($kind) needs attention', (error) => {
    expect(answerToSubmit(err(error), claim).kind).toBe('needs_attention');
  });
});

describe('answerToEnquiry', () => {
  it('reads the payout status under our reference', () => {
    expect(answerToEnquiry(ok(payout()), claim)).toEqual({ kind: 'paid', payoutId: 'po_1' });
    expect(answerToEnquiry(ok(payout({ status: 'pending' })), claim)).toEqual({
      kind: 'pending',
      payoutId: 'po_1',
    });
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

  it.each([
    ['another reference', { reference: 'another-claim' }],
    ['another amount', { amount: '1234568' }],
    ['another currency', { currency: 'INR' }],
  ])('attack: a payout for %s is not settled', (_what, patch) => {
    expect(answerToEnquiry(ok(payout(patch)), claim).kind).toBe('needs_attention');
  });
});

describe('timing', () => {
  it('fills defaults and keeps valid overrides', () => {
    expect(resolveTiming(undefined)).toEqual({ ok: true, timing: DEFAULT_TIMING });
    expect(resolveTiming({ pollIntervalMs: 50 })).toMatchObject({
      ok: true,
      timing: { pollIntervalMs: 50, notFoundWindowMs: DEFAULT_TIMING.notFoundWindowMs },
    });
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('refuses %d', (value) => {
    expect(resolveTiming({ notFoundWindowMs: value }).ok).toBe(false);
  });

  it.each(Object.keys(DEFAULT_TIMING))('validates %s (no timing key skips the check)', (key) => {
    expect(resolveTiming({ [key]: -1 }).ok).toBe(false);
  });

  it('refuses a fractional pay-call budget', () => {
    expect(resolveTiming({ maxPayCalls: 1.5 }).ok).toBe(false);
  });

  it('poll delay doubles and stops at the maximum', () => {
    const timing = { ...DEFAULT_TIMING, pollIntervalMs: 100, maxPollIntervalMs: 350 };
    expect([0, 1, 2, 3, 1000].map((n) => pollDelayMs(timing, n))).toEqual([
      100, 200, 350, 350, 350,
    ]);
  });

  it('reversal delay doubles up to its own cap, one hour by default', () => {
    const timing = { ...DEFAULT_TIMING, pollIntervalMs: 100, reversalRetryCapMs: 350 };
    expect([0, 1, 2, 1000].map((n) => reversalDelayMs(timing, n))).toEqual([100, 200, 350, 350]);
    expect(reversalDelayMs(DEFAULT_TIMING, 1000)).toBe(60 * 60_000);
  });

  it('asks for a chain ending every five minutes, then every hour once it is late', () => {
    const late = DEFAULT_TIMING.endingLateMs;
    expect(endingDelayMs(DEFAULT_TIMING, 300, late - 1)).toBe(5 * 60_000);
    expect(endingDelayMs(DEFAULT_TIMING, 300, late)).toBe(60 * 60_000);
    // Never more often than before.
    const timing = { ...DEFAULT_TIMING, reversalRetryCapMs: 1000 };
    expect(endingDelayMs(timing, 300, late)).toBe(5 * 60_000);
  });

  it('isStuck turns true exactly at the limit', () => {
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

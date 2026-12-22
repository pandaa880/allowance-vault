import type { ClaimFacts, ClaimStatus } from '@allowance-vault/ledger';
import { describe, expect, it } from 'vitest';
import { planActions } from '../../src/domain/plan-actions.js';
import { reconcile } from '../../src/domain/reconcile.js';
import type { Finding, StatementEntry } from '../../src/domain/report.js';

const WINDOW = { from: 1_000, to: 2_000 };
const AMOUNT = 1_234_567n;
const CLAIM = '00000000-0000-4000-8000-000000000001';

const claim = (
  status: ClaimStatus = { state: 'paid', receiptVerified: true },
  bookedAt: number | null = 1_500,
): ClaimFacts => ({
  record: { claimId: CLAIM, scope: 'period-1', currency: 'USDC', amount: AMOUNT },
  status,
  payouts: bookedAt === null ? [] : [{ payoutId: 'po_1', bookedAt }],
  refunds: [],
});

const line = (overrides: Partial<StatementEntry> = {}): StatementEntry => ({
  type: 'payout',
  payoutId: 'po_1',
  reference: CLAIM,
  amount: AMOUNT,
  currency: 'USDC',
  at: 1_400,
  ...overrides,
});

const reversal = (overrides: Partial<StatementEntry> = {}): StatementEntry =>
  line({ type: 'reversal', reason: 'partner_recall', ...overrides });

const plan = (lines: readonly StatementEntry[], facts: ClaimFacts) =>
  planActions(reconcile(lines, [facts], WINDOW));

const START = {
  type: 'start_reversal',
  claimId: CLAIM,
  payoutId: 'po_1',
  reason: 'partner_recall',
};

const unbookedReversal = (overrides: Partial<Finding> = {}): Finding => ({
  kind: 'reversal_not_booked',
  claimId: CLAIM,
  payoutId: 'po_1',
  reason: 'partner_recall',
  ...overrides,
});

const fromFindings = (findings: readonly Finding[]) =>
  planActions({
    window: WINDOW,
    clean: false,
    findings,
    matched: { settled: 0, reversed: 0, inProgress: [] },
  });

describe('planActions', () => {
  it('A1 plans a settle for a verified match and a reversal with the partner reason', () => {
    expect(plan([line()], claim())).toEqual([{ type: 'settle', claimId: CLAIM, payoutId: 'po_1' }]);
    expect(plan([line(), reversal()], claim())).toEqual([START]);
  });

  it('A4 an unverified paid match is left alone', () => {
    expect(plan([line()], claim({ state: 'paid', receiptVerified: false }))).toEqual([]);
  });

  it.each([
    ['amount_mismatch', [line({ amount: 7n })]],
    ['extra_payout', [line(), line({ payoutId: 'po_other' })]],
  ])('A5 a verified paid claim with %s is not settled', (_kind, lines) => {
    expect(plan(lines, claim())).toEqual([]);
  });

  it('A6 a reversal of a payout not yet booked is started (not_booked alongside)', () => {
    const unbooked = claim({ state: 'reserved' }, null);
    expect(plan([line(), reversal()], unbooked)).toEqual([START]);
  });

  it.each([
    ['amount', reversal({ amount: 7n })],
    ['currency', reversal({ currency: 'INR' })],
  ])('A9 a reversal line with the wrong %s starts nothing', (_what, wrong) => {
    expect(plan([line(), wrong], claim())).toEqual([]);
  });

  it('A9 a wrong reversal seen only in the lookback starts nothing', () => {
    const lines = [line({ at: 1 }), reversal({ at: 2, amount: 7n })];
    expect(plan(lines, claim(undefined, 5))).toEqual([]);
  });

  it.each([
    ['with its payout line', [line(), reversal()]],
    ['from the reversal line alone', [reversal()]],
  ])('A10 a reversal for a failed claim starts nothing and is reported, %s', (_name, lines) => {
    const failed = claim({ state: 'failed', reason: 'partner_failed' }, null);
    expect(plan(lines, failed)).toEqual([]);
    expect(reconcile(lines, [failed], WINDOW).findings.map((f) => f.kind)).toContain(
      'paid_but_failed',
    );
  });

  it('A11 a payout we never booked, with no reversal line, gives no action', () => {
    expect(plan([line()], claim({ state: 'reserved' }, null))).toEqual([]);
  });

  it('A6 one action per claim and payout', () => {
    expect(fromFindings([unbookedReversal(), unbookedReversal()])).toEqual([START]);
  });

  it('A6 conflicting reasons for a payout give no action', () => {
    const other = unbookedReversal({ reason: 'bank_return' });
    expect(fromFindings([unbookedReversal(), other])).toEqual([]);
  });

  it('A6 conflicting reversal lines stay reported and block', () => {
    const lines = [line(), reversal(), reversal({ reason: 'bank_return' })];
    expect(plan(lines, claim())).toEqual([]);
    const { findings } = reconcile(lines, [claim()], WINDOW);
    expect(findings.map((f) => f.kind)).toContain('duplicate_line');
  });

  it('A11 an unbooked payout without its own reversal blocks the claim', () => {
    const unbooked: Finding = { kind: 'not_booked', claimId: CLAIM, payoutId: 'po_2' };
    expect(fromFindings([unbookedReversal(), unbooked])).toEqual([]);
  });

  it('A6 a payout line older than the lookback does not stop the reversal', () => {
    expect(plan([reversal()], claim(undefined, 5))).toEqual([START]);
  });
});

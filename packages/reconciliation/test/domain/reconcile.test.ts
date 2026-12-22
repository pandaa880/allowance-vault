import type { ClaimFacts, ClaimStatus } from '@allowance-vault/ledger';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { reconcile } from '../../src/domain/reconcile.js';
import { toJson, toMarkdown } from '../../src/domain/render.js';
import type { FindingKind, StatementEntry } from '../../src/domain/report.js';

const WINDOW = { from: 1_000, to: 2_000 };
const AMOUNT = 1_234_567n;
const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const PAID: ClaimStatus = { state: 'paid', receiptVerified: true };
const FAILED: ClaimStatus = { state: 'failed', reason: 'partner_failed' };

/** A claim with payout `po_<n>` booked inside the window. */
const claim = (n: number, overrides: Partial<ClaimFacts> = {}): ClaimFacts => ({
  record: { claimId: id(n), scope: 'period-1', currency: 'USDC', amount: AMOUNT },
  status: PAID,
  payouts: [{ payoutId: `po_${n}`, bookedAt: 1_500 }],
  refundedPayoutIds: [],
  ...overrides,
});

const line = (n: number, overrides: Partial<StatementEntry> = {}): StatementEntry => ({
  type: 'payout',
  payoutId: `po_${n}`,
  reference: id(n),
  amount: AMOUNT,
  currency: 'USDC',
  at: 1_400,
  ...overrides,
});

const reportShape = z.object({ findings: z.array(z.record(z.string(), z.string())) });

const run = (lines: readonly StatementEntry[], claims: readonly ClaimFacts[]) =>
  reconcile(lines, claims, WINDOW);
const kinds = (lines: readonly StatementEntry[], claims: readonly ClaimFacts[]): FindingKind[] =>
  run(lines, claims).findings.map((f) => f.kind);

describe('reconcile', () => {
  it('M1 a clean statement gives only ready_to_settle and is clean', () => {
    const report = run([line(1), line(2)], [claim(1), claim(2)]);
    expect(report.findings.map((f) => f.kind)).toEqual(['ready_to_settle', 'ready_to_settle']);
    expect(report.clean).toBe(true);
  });

  it('M1 matching settled and reversed claims are only counted', () => {
    const report = run(
      [line(1), line(2), line(2, { type: 'reversal' })],
      [
        claim(1, { status: { state: 'settled' } }),
        claim(2, { status: { state: 'reversed' }, refundedPayoutIds: ['po_2'] }),
      ],
    );
    expect(report.findings).toEqual([]);
    expect(report.matched).toEqual({ settled: 1, reversed: 1, inProgress: 0 });
  });

  it('M2 missing_in_ledger: a line for an unknown claim', () => {
    const report = run([line(9)], []);
    expect(report.findings).toEqual([
      {
        kind: 'missing_in_ledger',
        claimId: id(9),
        payoutId: 'po_9',
        statementAmount: AMOUNT,
        statementCurrency: 'USDC',
      },
    ]);
    expect(report.clean).toBe(false);
  });

  it('M2 not_booked: known, not failed, no settle posting', () => {
    const unbooked = claim(1, { status: { state: 'reserved' }, payouts: [] });
    expect(kinds([line(1)], [unbooked])).toEqual(['not_booked']);
  });

  it('M2 paid_but_failed: the partner paid a claim we failed', () => {
    expect(kinds([line(1)], [claim(1, { status: FAILED, payouts: [] })])).toEqual([
      'paid_but_failed',
    ]);
  });

  it('M2 missing_at_partner: booked in the window, no line', () => {
    expect(run([], [claim(1)]).findings).toEqual([
      {
        kind: 'missing_at_partner',
        claimId: id(1),
        payoutId: 'po_1',
        ledgerAmount: AMOUNT,
        ledgerCurrency: 'USDC',
      },
    ]);
  });

  it('M2 amount_mismatch carries both amounts', () => {
    expect(run([line(1, { amount: 7n })], [claim(1)]).findings).toEqual([
      expect.objectContaining({
        kind: 'amount_mismatch',
        ledgerAmount: AMOUNT,
        statementAmount: 7n,
      }),
    ]);
  });

  it('M2 currency_mismatch', () => {
    expect(kinds([line(1, { currency: 'INR' })], [claim(1)])).toEqual(['currency_mismatch']);
  });

  it('M2 extra_payout: an id other than the booked one', () => {
    const report = run([line(1), line(1, { payoutId: 'po_other' })], [claim(1)]);
    expect(report.findings.map((f) => [f.kind, f.payoutId])).toEqual([
      ['extra_payout', 'po_other'],
    ]);
  });

  it('M2 extra_payout: two ids and none booked', () => {
    const unbooked = claim(1, { status: { state: 'reserved' }, payouts: [] });
    expect(kinds([line(1), line(1, { payoutId: 'po_other' })], [unbooked])).toEqual([
      'extra_payout',
      'not_booked',
      'extra_payout',
      'not_booked',
    ]);
  });

  it('M2 reversal_not_booked: a reversal line without a refund posting', () => {
    expect(kinds([line(1), line(1, { type: 'reversal' })], [claim(1)])).toEqual([
      'reversal_not_booked',
    ]);
  });

  it('M2 unverified_receipt: matching, paid, receipt unverified', () => {
    const unverified = claim(1, { status: { state: 'paid', receiptVerified: false } });
    const report = run([line(1)], [unverified]);
    expect(report.findings.map((f) => f.kind)).toEqual(['unverified_receipt']);
    expect(report.clean).toBe(false);
  });

  it('M2 ready_to_settle: matching, paid, verified', () => {
    expect(kinds([line(1)], [claim(1)])).toEqual(['ready_to_settle']);
  });

  it('M3 one injected mismatch is the only finding', () => {
    const settled = { status: { state: 'settled' } } as const;
    const report = run(
      [line(1), line(2, { amount: AMOUNT + 1n }), line(3)],
      [claim(1, settled), claim(2, settled), claim(3, settled)],
    );
    expect(report.findings.map((f) => [f.kind, f.claimId])).toEqual([['amount_mismatch', id(2)]]);
  });

  it('M4 a line at from is reported, a line before it is not', () => {
    expect(kinds([line(9, { at: 1_000 })], [])).toEqual(['missing_in_ledger']);
    expect(kinds([line(9, { at: 999 })], [])).toEqual([]);
  });

  it('M4 a line at to is left out, one just before it is reported', () => {
    expect(kinds([line(9, { at: 2_000 })], [])).toEqual([]);
    expect(kinds([line(9, { at: 1_999 })], [])).toEqual(['missing_in_ledger']);
  });

  it('M4 a booking at from is in the window, one at to is not', () => {
    expect(kinds([], [booked(1_000)])).toEqual(['missing_at_partner']);
    expect(kinds([], [booked(2_000)])).toEqual([]);
    expect(kinds([], [booked(999)])).toEqual([]);
  });

  it('M4 a payout created before from but booked inside it is not missing_at_partner', () => {
    expect(kinds([line(1, { at: 500 })], [claim(1)])).toEqual(['ready_to_settle']);
  });

  it('M5 a reversed and refunded payout has nothing to report', () => {
    const reversed = claim(1, { status: { state: 'reversed' }, refundedPayoutIds: ['po_1'] });
    const report = run([line(1), line(1, { type: 'reversal' })], [reversed]);
    expect(report.findings).toEqual([]);
    expect(report.clean).toBe(true);
  });

  it('M8 markdown and JSON list the same findings', () => {
    const report = run([line(1, { amount: 7n }), line(9), line(2)], [claim(1), claim(2)]);
    const json = reportShape.parse(JSON.parse(toJson(report)));
    const rows = toMarkdown(report)
      .split('\n')
      .filter((row) => row.startsWith('| '))
      .slice(2)
      .map((row) => row.slice(2, -2).split(' | '));
    const columns = [
      'kind',
      'claimId',
      'payoutId',
      'ledgerAmount',
      'ledgerCurrency',
      'statementAmount',
      'statementCurrency',
    ];
    expect(rows).toEqual(json.findings.map((f) => columns.map((column) => f[column] ?? '-')));
    expect(rows).toHaveLength(3);
  });

  it('M8 statement text cannot break out of its markdown cell', () => {
    const hostile = run([line(9, { reference: 'a | b\n| forged' })], []);
    expect(toMarkdown(hostile)).toContain('a \\| b \\| forged');
  });

  it('M9 every reordering of the lines gives the same report', () => {
    const lines = [
      line(1),
      line(1, { type: 'reversal', amount: 7n }),
      line(1, { payoutId: 'po_other' }),
      line(1, { amount: 8n }),
      line(2),
      line(9),
    ];
    const claims = [claim(1), claim(2)];
    const expected = toJson(run(lines, claims));
    const different = permutations(lines).filter(
      (order) => toJson(run(order, claims)) !== expected,
    );
    expect(different).toEqual([]);
  });
});

/** Claim 1 with its payout booked at the given time. */
function booked(bookedAt: number): ClaimFacts {
  return claim(1, { payouts: [{ payoutId: 'po_1', bookedAt }] });
}

/** Every ordering: the statements here are small enough to try them all. */
function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, index) =>
    permutations(items.toSpliced(index, 1)).map((rest) => [item, ...rest]),
  );
}

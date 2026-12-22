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

/** The refund posting of payout `po_<n>`, inside the window unless told otherwise. */
const refund = (n: number, bookedAt = 1_600) => ({ payoutId: `po_${n}`, bookedAt });

/** A claim with payout `po_<n>` booked inside the window. */
const claim = (n: number, overrides: Partial<ClaimFacts> = {}): ClaimFacts => ({
  record: { claimId: id(n), scope: 'period-1', currency: 'USDC', amount: AMOUNT },
  status: PAID,
  payouts: [{ payoutId: `po_${n}`, bookedAt: 1_500 }],
  refunds: [],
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
        claim(2, { status: { state: 'reversed' }, refunds: [refund(2)] }),
      ],
    );
    expect(report.findings).toEqual([]);
    expect(report.matched).toEqual({ settled: 1, reversed: 1, inProgress: [] });
    expect(report.clean).toBe(true);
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
    expect(report.clean).toBe(false);
    expect(report.matched).toEqual({ settled: 2, reversed: 0, inProgress: [] });
  });

  it('M4 an unresolved line from before from (the lookback) is still reported', () => {
    expect(kinds([line(9, { at: 1 })], [])).toEqual(['missing_in_ledger']);
    const unbooked = claim(1, { status: { state: 'reserved' }, payouts: [] });
    expect(kinds([line(1, { at: 1 })], [unbooked])).toEqual(['not_booked']);
    const failed = claim(1, { status: FAILED, payouts: [] });
    expect(kinds([line(1, { at: 1 })], [failed])).toEqual(['paid_but_failed']);
  });

  it('M4 a resolved line from before from belongs to another run', () => {
    const report = run([line(1, { at: 1, amount: 7n })], [claim(1, { payouts: [booked(5)] })]);
    expect(report.findings).toEqual([]);
    expect(report.matched).toEqual({ settled: 0, reversed: 0, inProgress: [] });
  });

  it('M4 a line at to is left out, one just before it is reported', () => {
    expect(kinds([line(9, { at: 2_000 })], [])).toEqual([]);
    expect(kinds([line(9, { at: 1_999 })], [])).toEqual(['missing_in_ledger']);
  });

  it('M4 a booking at from is in the window, one at to is not', () => {
    expect(bookedKinds(1_000)).toEqual(['missing_at_partner']);
    expect(bookedKinds(2_000)).toEqual([]);
    expect(bookedKinds(999)).toEqual([]);
  });

  it('M4 a payout created before from but booked inside it is not missing_at_partner', () => {
    expect(kinds([line(1, { at: 500 })], [claim(1)])).toEqual(['ready_to_settle']);
  });

  it('M5 a reversed and refunded payout has nothing to report', () => {
    const reversed = claim(1, { status: { state: 'reversed' }, refunds: [refund(1)] });
    const report = run([line(1), line(1, { type: 'reversal' })], [reversed]);
    expect(report.findings).toEqual([]);
    expect(report.clean).toBe(true);
  });

  it('R1 two booked payouts are extra_payout even when the statement lists both', () => {
    const twice = claim(1, {
      payouts: [booked(1_500), { payoutId: 'po_other', bookedAt: 1_500 }],
    });
    const report = run([line(1), line(1, { payoutId: 'po_other' })], [twice]);
    expect(report.findings.map((f) => [f.kind, f.payoutId])).toEqual([
      ['extra_payout', 'po_1'],
      ['extra_payout', 'po_other'],
    ]);
    expect(report.clean).toBe(false);
  });

  it('R2 a paid claim with a refund posting is a status_mismatch, not ready_to_settle', () => {
    const report = run([line(1)], [claim(1, { refunds: [refund(1, 5)] })]);
    expect(report.findings.map((f) => [f.kind, f.payoutId])).toEqual([['status_mismatch', 'po_1']]);
    expect(report.clean).toBe(false);
  });

  it('R2 a paid and refunded claim is a status_mismatch from lookback lines alone', () => {
    const refunded = claim(1, { payouts: [booked(5)], refunds: [refund(1, 6)] });
    expect(kinds([line(1, { at: 1 })], [refunded])).toEqual(['status_mismatch']);
  });

  it('R2 a paid claim with a reversal line is not ready_to_settle', () => {
    expect(kinds([line(1), line(1, { type: 'reversal' })], [claim(1)])).not.toContain(
      'ready_to_settle',
    );
  });

  it('R1 a late second payout seen only in the lookback is still extra_payout', () => {
    const old = claim(1, { payouts: [booked(5)] });
    const report = run([line(1, { payoutId: 'po_late', at: 1 })], [old]);
    expect(report.findings.map((f) => [f.kind, f.payoutId])).toEqual([['extra_payout', 'po_late']]);
  });

  it('R4 an unbooked reversal seen only in the lookback is still reported', () => {
    const old = claim(1, { payouts: [booked(5)] });
    expect(kinds([line(1, { type: 'reversal', at: 1 })], [old])).toEqual(['reversal_not_booked']);
  });

  it.each<ClaimStatus>([
    { state: 'requested' },
    { state: 'reserved' },
    { state: 'payout_unknown' },
    { state: 'fx_hold' },
    FAILED,
  ])('R2 a refund posting on a $state claim is a status_mismatch', (status) => {
    expect(kinds([], [claim(1, { status, payouts: [], refunds: [refund(1, 5)] })])).toEqual([
      'status_mismatch',
    ]);
  });

  it('M4 a line at from puts its claim in the window', () => {
    const old = claim(1, { payouts: [booked(5)] });
    expect(kinds([line(1, { at: 1_000, amount: 7n })], [old])).toEqual(['amount_mismatch']);
    expect(kinds([line(1, { at: 999, amount: 7n })], [old])).toEqual([]);
  });

  it('R2 reversed with no refund posting is a status_mismatch', () => {
    const reversed = claim(1, { status: { state: 'reversed' } });
    expect(kinds([line(1)], [reversed])).toEqual(['status_mismatch']);
  });

  it('R2 settled with a refund and a reversal line is clean', () => {
    const adjusted = claim(1, { status: { state: 'settled' }, refunds: [refund(1)] });
    const report = run([line(1), line(1, { type: 'reversal' })], [adjusted]);
    expect(report.findings).toEqual([]);
    expect(report.clean).toBe(true);
  });

  it('R3 refund_without_reversal: a refund booked in the window with no reversal line', () => {
    const settled = { status: { state: 'settled' } } as const;
    const refunded = (at: number) => claim(1, { ...settled, refunds: [refund(1, at)] });
    expect(kinds([line(1)], [refunded(1_000)])).toEqual(['refund_without_reversal']);
    expect(kinds([line(1)], [refunded(999)])).toEqual([]);
    expect(kinds([line(1)], [refunded(2_000)])).toEqual([]);
  });

  it('R5 a repeated payout id and type is a duplicate_line', () => {
    expect(kinds([line(1), line(1)], [claim(1)])).toEqual(['duplicate_line']);
    expect(kinds([line(9), line(9)], [])).toEqual(['duplicate_line', 'missing_in_ledger']);
    const old = claim(1, { payouts: [booked(5)] });
    expect(kinds([line(1, { at: 1 }), line(1, { at: 2 })], [old])).toEqual(['duplicate_line']);
  });

  it('R5 a reversal line alone does not satisfy missing_at_partner', () => {
    const reversed = claim(1, { status: { state: 'reversed' }, refunds: [refund(1)] });
    expect(kinds([line(1, { type: 'reversal' })], [reversed])).toEqual(['missing_at_partner']);
  });

  it('R7 claims in progress are listed by id', () => {
    const report = run([line(2), line(1)], [waiting(2), waiting(1)]);
    expect(report.matched.inProgress).toEqual([id(1), id(2)]);
    expect(toMarkdown(report)).toContain(`In progress: ${id(1)}, ${id(2)}`);
  });

  it('R9 markdown drops control characters from statement text', () => {
    const hostile = run([line(9, { reference: 'a\u001B[2J\u0000b\u202Ec' })], []);
    // Line feeds are the report's own; no other control or formatting character may remain.
    expect(toMarkdown(hostile).replaceAll('\n', '')).not.toMatch(/[\p{Cc}\p{Cf}]/u);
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

/** Payout `po_1` booked at the given time. */
function booked(bookedAt: number) {
  return { payoutId: 'po_1', bookedAt };
}

/** The findings for claim 1 booked at the given time, with an empty statement. */
function bookedKinds(bookedAt: number): FindingKind[] {
  return kinds([], [claim(1, { payouts: [booked(bookedAt)] })]);
}

/** A claim booked and listed, whose status is still `reserved`. */
function waiting(n: number): ClaimFacts {
  return claim(n, { status: { state: 'reserved' } });
}

/** Every ordering: the statements here are small enough to try them all. */
function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, index) =>
    permutations(items.toSpliced(index, 1)).map((rest) => [item, ...rest]),
  );
}

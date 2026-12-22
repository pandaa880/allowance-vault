import type { Pool } from 'pg';
import { expect } from 'vitest';
import type { PeriodSummary } from '../../src/domain/journal.js';
import { CLAIMS, type World } from './command-world.js';
import { world as sql } from './sql.js';

/** F1-F8, computed from the journal rows themselves and compared with what the ledger reports. */

interface Entry {
  readonly txn_id: string;
  readonly txn_kind: string;
  readonly claim_id: string | null;
  readonly scope: string;
  readonly account: string;
  readonly currency: string;
  readonly direction: 'debit' | 'credit';
  readonly amount: string;
}

interface Transition {
  readonly claim_id: string;
  readonly seq: number;
  readonly from_state: string;
  readonly event: string;
  readonly to_state: string;
}

export interface Snapshot {
  readonly rows: ReadonlySet<string>;
  readonly entries: readonly Entry[];
  readonly transitions: readonly Transition[];
  /** The ledger's own summary of each period. */
  readonly summaries: readonly PeriodSummary[];
}

export async function snapshot(pool: Pool, w: World): Promise<Snapshot> {
  const owned = [w.scopes, w.claimIds];
  const rows = await pool.query<{ row: string }>(sql.rows, [...owned, `${w.keyPrefix}%`]);
  const entries = await pool.query<Entry>(sql.entries, owned);
  const transitions = await pool.query<Transition>(sql.transitions, [w.claimIds]);
  const summaries = await Promise.all(w.scopes.map((scope) => w.ledger.periodSummary(scope)));
  return {
    rows: new Set(rows.rows.map((r) => r.row)),
    entries: entries.rows,
    transitions: transitions.rows,
    summaries,
  };
}

const total = (entries: readonly Entry[], account: string, direction: Entry['direction']): bigint =>
  entries
    .filter((e) => e.account === account && e.direction === direction)
    .reduce((sum, e) => sum + BigInt(e.amount), 0n);

const net = (entries: readonly Entry[], account: string): bigint =>
  total(entries, account, 'debit') - total(entries, account, 'credit');

const txnCount = (entries: readonly Entry[]): number => new Set(entries.map((e) => e.txn_id)).size;

/**
 * One period, from the journal. `unused` is the net of the `source` counter-account, which is
 * independent of the other kinds: it equals the conservation sum only if the flows are right.
 */
function periodFromJournal(entries: readonly Entry[], scope: string): PeriodSummary {
  const own = entries.filter((e) => e.scope === scope);
  return {
    authorized: -net(own, 'authorized'),
    reserved: net(own, 'reserved'),
    released: net(own, 'released'),
    refunded: net(own, 'refunded'),
    fxAdjustment: net(own, 'fx_adjustment'),
    restored: -net(own, 'restored'),
    unused: net(own, 'source'),
  };
}

/** F2 (balance): every transaction has at least two entries and debits equal credits. */
function checkBalanced(entries: readonly Entry[]): void {
  const perTxn = new Map<string, { count: number; net: bigint }>();
  for (const e of entries) {
    const key = `${e.txn_id} ${e.currency}`;
    const seen = perTxn.get(key) ?? { count: 0, net: 0n };
    const signed = e.direction === 'debit' ? BigInt(e.amount) : -BigInt(e.amount);
    perTxn.set(key, { count: seen.count + 1, net: seen.net + signed });
  }
  const bad = [...perTxn].filter(([, t]) => t.count < 2 || t.net !== 0n);
  expect(bad, 'F2: unbalanced transaction').toEqual([]);
}

/** F1 and F3, per claim. */
function checkClaim(entries: readonly Entry[], claimId: string, amount: bigint): void {
  const own = entries.filter((e) => e.claim_id === claimId);
  const debits = (account: string) =>
    own.filter((e) => e.account === account && e.direction === 'debit');
  const exits = own.filter((e) => e.account === 'reserved' && e.direction === 'credit');
  const settles = own.filter((e) => e.txn_kind === 'settle');

  expect(txnCount(settles), 'F1: settle postings').toBeLessThanOrEqual(1);
  expect(txnCount(debits('released')), 'F1: released debits').toBeLessThanOrEqual(1);
  expect(txnCount(exits), 'F3: exits from reserved (released or settled)').toBeLessThanOrEqual(1);
  expect(total(own, 'reserved', 'debit') <= amount, 'F3: reserved more than the claim').toBe(true);
  expect(net(own, 'reserved') >= 0n, 'F3: more left reserved than entered').toBe(true);
  expect(
    total(own, 'refunded', 'debit') <= total(own, 'released', 'debit'),
    'F3: refunded more than released',
  ).toBe(true);
  expect(
    total(own, 'restored', 'credit') <= total(own, 'refunded', 'debit'),
    'F3: restored more than refunded',
  ).toBe(true);
}

/** F4 and F5, per period. `funded` is what the accepted `fund` calls added up to. */
function checkPeriod(
  before: Snapshot,
  after: Snapshot,
  scope: string,
  period: number,
  funded: bigint,
): void {
  const was = periodFromJournal(before.entries, scope);
  const is = periodFromJournal(after.entries, scope);
  const conserved =
    is.unused + is.reserved + is.released + is.refunded + is.fxAdjustment - is.restored;

  expect(after.summaries[period], 'F4: the ledger summary differs from the journal').toEqual(is);
  expect(is.authorized, 'F4: authorized differs from the accepted funds').toBe(funded);
  expect(conserved, 'F4: conservation').toBe(is.authorized);
  expect(is.refunded >= was.refunded, 'F4: refunded decreased').toBe(true);
  expect(is.restored <= is.refunded, 'F4: restored more than refunded').toBe(true);
  expect(is.unused <= is.authorized, 'F4: unused above authorized').toBe(true);

  const added = after.entries.filter(
    (e) => e.scope === scope && !before.entries.some((old) => old.txn_id === e.txn_id),
  );
  const fxBooked = added.some((e) => e.txn_kind === 'fx_adjustment');
  if (is.unused < 0n && is.unused < was.unused) {
    expect(fxBooked, 'F5: unused went below zero without an fx adjustment').toBe(true);
  }
  if (is.unused < 0n) {
    expect(is.fxAdjustment > 0n, 'F5: negative unused with no fx adjustment').toBe(true);
  }
  // Run together with an fx adjustment, the reserve may have gone first.
  if (added.some((e) => e.txn_kind === 'reserve') && !fxBooked) {
    expect(is.unused >= 0n, 'F5: a reserve succeeded in a period with negative unused').toBe(true);
  }
}

/** The claim lifecycle of ADR 0012 and 0014, written out as `from event to`. */
const LIFECYCLE: ReadonlySet<string> = new Set([
  'requested reserved reserved',
  'requested reserve_refused failed',
  'reserved submit_unknown payout_unknown',
  'reserved partner_paid paid',
  'reserved partner_failed failed',
  'reserved fx_hold fx_hold',
  'fx_hold reconfirmed reserved',
  'fx_hold fx_declined failed',
  'fx_hold fx_hold_expired failed',
  'payout_unknown partner_paid paid',
  'payout_unknown partner_failed failed',
  // The unverified receipt upgraded by a signed webhook.
  'paid partner_paid paid',
  'paid reconciled settled',
  'paid partner_reversed reversed',
]);

/** F7: each claim's history is one unbroken path through the lifecycle. */
async function checkLifecycle(w: World, after: Snapshot): Promise<void> {
  for (const claimId of w.claimIds) {
    let state = 'requested';
    const history = after.transitions.filter((t) => t.claim_id === claimId);
    for (const [i, t] of history.entries()) {
      expect({ seq: t.seq, from: t.from_state }, 'F7: broken history').toEqual({
        seq: i + 1,
        from: state,
      });
      expect(LIFECYCLE, 'F7: move outside the lifecycle').toContain(
        `${t.from_state} ${t.event} ${t.to_state}`,
      );
      state = t.to_state;
    }
    const view = await w.ledger.claimStatus(claimId);
    if (view.ok) expect(view.value.status.state, 'F7: status differs from history').toBe(state);
  }
}

/** Everything that must hold after any step, however its calls went. */
export async function checkStep(
  w: World,
  before: Snapshot,
  after: Snapshot,
  funded: readonly bigint[],
): Promise<void> {
  const gone = [...before.rows].filter((row) => !after.rows.has(row));
  expect(gone, 'F2: a row changed or disappeared').toEqual([]);
  checkBalanced(after.entries);
  for (const [i, claim] of CLAIMS.entries()) {
    checkClaim(after.entries, w.claimIds[i] ?? '', claim.amount);
  }
  for (const [i, scope] of w.scopes.entries()) {
    checkPeriod(before, after, scope, i, funded[i] ?? 0n);
  }
  await checkLifecycle(w, after);
}

export const newRows = (before: Snapshot, after: Snapshot): string[] =>
  [...after.rows].filter((row) => !before.rows.has(row));

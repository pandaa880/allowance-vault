import type { Pool } from 'pg';
import { expect } from 'vitest';
import { z } from 'zod';
import type { PeriodSummary } from '../../src/domain/journal.js';
import { CLAIMS, type Call, type ExpectedTxn, type World } from './command-world.js';
import { world as sql } from './sql.js';

/** F1-F8, computed from the journal rows themselves and compared with what the ledger reports. */

interface Entry {
  readonly txn_id: string;
  readonly txn_kind: string;
  readonly claim_id: string | null;
  readonly key: string | null;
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

/** The calls' own keys and every key the ledger could build for them (payouts 0 and 1). */
const possibleKeys = (w: World): string[] => [
  ...w.expected.keys(),
  ...w.claimIds.flatMap((claimId) =>
    ['refund', 'restore', 'fx'].flatMap((kind) =>
      [0, 1].map((payout) => `${kind}:${claimId}:payout-${payout}`),
    ),
  ),
];

export async function snapshot(pool: Pool, w: World): Promise<Snapshot> {
  const owned = [w.scopes, w.claimIds, possibleKeys(w)];
  const rows = await pool.query<{ row: string }>(sql.rows, owned);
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

/** Debited and credited account of each transaction kind. */
const SHAPES: Readonly<Record<string, readonly [string, string]>> = {
  fund: ['source', 'authorized'],
  reserve: ['reserved', 'source'],
  settle: ['released', 'reserved'],
  release: ['source', 'reserved'],
  refund: ['refunded', 'released'],
  restore: ['source', 'restored'],
  fx_adjustment: ['fx_adjustment', 'source'],
};

/** What the transaction under `key` must be. A refund or restore moves its claim's amount. */
function expectedTxn(w: World, key: string): ExpectedTxn | undefined {
  const [kind = '', claimId = ''] = key.split(':');
  const claim = CLAIMS[w.claimIds.indexOf(claimId)];
  if ((kind !== 'refund' && kind !== 'restore') || !claim) return w.expected.get(key);
  return { kind, claimId, scope: w.scopes[claim.period] ?? '', amount: claim.amount };
}

/** F2: every transaction has exactly the two entries its kind and its call allow. */
function checkShapes(w: World, entries: readonly Entry[]): void {
  for (const [txnId, own] of Map.groupBy(entries, (e) => e.txn_id)) {
    const [first] = own;
    const expected = expectedTxn(w, first?.key ?? '');
    expect(
      expected,
      `F2: transaction ${txnId} under no key of a call: ${first?.key}`,
    ).toBeDefined();
    if (!expected) continue;
    const [debit, credit] = SHAPES[expected.kind] ?? [];
    const line = (account: string | undefined, direction: string) =>
      [expected.scope, account, direction, expected.amount, 'USDC'].join(' ');
    expect(
      {
        kind: first?.txn_kind,
        claimId: first?.claim_id,
        entries: own
          .map((e) => [e.scope, e.account, e.direction, e.amount, e.currency].join(' '))
          .toSorted(),
      },
      `F2: shape of ${expected.kind}`,
    ).toEqual({
      kind: expected.kind,
      claimId: expected.claimId,
      entries: [line(debit, 'debit'), line(credit, 'credit')].toSorted(),
    });
  }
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
  if (exits.length > 0) expect(net(own, 'reserved'), 'F3: reserved after an exit').toBe(0n);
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
  // `unused` is the one balance that may go below zero (F5).
  for (const [account, balance] of Object.entries(is)) {
    if (account !== 'unused') expect(balance >= 0n, `F4: ${account} below zero`).toBe(true);
  }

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
  // Even in the kindest order (every call that frees cap first, the fx adjustment last) the
  // step's reserves must have fitted.
  const reserves = added.filter((e) => e.txn_kind === 'reserve');
  if (reserves.length > 0) {
    const freed = total(
      added.filter((e) => e.txn_kind !== 'reserve' && e.txn_kind !== 'fx_adjustment'),
      'source',
      'debit',
    );
    const room = was.unused + freed - total(reserves, 'source', 'credit');
    expect(room >= 0n, 'F5: a reserve succeeded without room in its period').toBe(true);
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
  'reserved ended_on_chain failed',
  'fx_hold ended_on_chain failed',
  'payout_unknown ended_on_chain failed',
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
    const opened = [...after.rows].some(
      (row) => row.startsWith('claims ') && row.includes(claimId),
    );
    const view = await w.ledger.claimStatus(claimId);
    expect(
      view.ok ? view.value.status.state : view.error.kind,
      'F7: status differs from history',
    ).toBe(opened ? state : 'UnknownClaim');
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
  checkShapes(w, after.entries);
  for (const [i, claim] of CLAIMS.entries()) {
    checkClaim(after.entries, w.claimIds[i] ?? '', claim.amount);
  }
  for (const [i, scope] of w.scopes.entries()) {
    checkPeriod(before, after, scope, i, funded[i] ?? 0n);
  }
  await checkLifecycle(w, after);
}

const columns = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]));

/** What a row is, in the terms of a call's `footprint`. `keys` maps a txn id to its key. */
function signature(row: string, keys: ReadonlyMap<string, string>): string {
  const space = row.indexOf(' ');
  const table = row.slice(0, space);
  const r = columns.parse(JSON.parse(row.slice(space + 1)));
  switch (table) {
    case 'scopes':
    case 'accounts':
      return `scope:${r['scope']}`;
    case 'transactions':
      return `txn:${keys.get(r['id']?.toString() ?? '')}`;
    case 'journal_entries':
      return `txn:${keys.get(r['txn_id']?.toString() ?? '')}`;
    case 'idempotency_keys':
      return `key:${r['key']}`;
    case 'claims':
      return `claim:${r['claim_id']}`;
    case 'claim_transitions':
      return `transition:${r['claim_id']}:${r['event']}`;
    case 'post_settlement_adjustments':
      return `adjustment:${r['claim_id']}:${r['partner_payout_id']}`;
    case 'claim_fx_terms':
      return `terms:${r['claim_id']}`;
    case 'claim_confirmed_rates':
      // The first rate has no key: it is written with the terms.
      return r['idempotency_key'] === null
        ? `terms:${r['claim_id']}`
        : `rate:${r['claim_id']}:${r['idempotency_key']}`;
    case 'claim_quotes':
      return `quote:${r['quote_id']}`;
    default:
      return table;
  }
}

/**
 * A reversal writes exactly what the claim's state and period require. `settled` is read after the
 * step: a claim once reconciled is never `reversed`, and a `reversed` one is never reconciled.
 */
function checkRequired(
  required: NonNullable<Call['required']>,
  call: Call,
  own: readonly string[],
  after: Snapshot,
): void {
  const settled = after.transitions.some(
    (t) =>
      t.event === 'reconciled' &&
      call.footprint.includes(`transition:${t.claim_id}:partner_reversed`),
  );
  // Accounts are created on first use, so whether a scope row is new depends on history.
  const rows = new Set(own.filter((s) => !s.startsWith('scope:')));
  expect([...rows].toSorted(), `F6: rows of an applied ${call.name}`).toEqual(
    required(settled).toSorted(),
  );
}

/**
 * F6 and F8, concurrent steps included: every new row belongs to a call that reported `applied`,
 * every such call wrote something, and each applied event wrote exactly its one status row.
 */
export function checkAttribution(
  before: Snapshot,
  after: Snapshot,
  applied: readonly Call[],
): void {
  const keys = new Map(after.entries.map((e) => [e.txn_id, e.key ?? '']));
  const written = [...after.rows]
    .filter((row) => !before.rows.has(row))
    .map((row) => signature(row, keys));
  const allowed = new Set(applied.flatMap((c) => c.footprint));
  expect(
    written.filter((s) => !allowed.has(s)),
    'F6/F8: rows no applied call accounts for',
  ).toEqual([]);
  for (const call of applied) {
    const own = written.filter((s) => call.footprint.includes(s));
    expect(own.length, `F6: applied ${call.name} wrote nothing`).toBeGreaterThan(0);
    if (call.required) checkRequired(call.required, call, own, after);
  }
  const events = applied.flatMap((c) => c.transition ?? []);
  for (const transition of new Set(events)) {
    expect(
      written.filter((s) => s === transition).length,
      'F6: one status row per applied event',
    ).toBe(events.filter((e) => e === transition).length);
  }
}

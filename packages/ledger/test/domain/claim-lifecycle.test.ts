import { describe, expect, it } from 'vitest';
import {
  CLAIM_STATES,
  isFinal,
  transition,
  type ClaimEvent,
  type ClaimStatus,
  type TransitionOutcome,
  type TransitionRejection,
} from '../../src/domain/claim-lifecycle.js';
import { err, ok, type Result } from '../../src/domain/result.js';

// Every status a claim can be in. `paid` is split by whether its receipt is a signed webhook,
// `failed` by its path: the reserve was refused, the partner failed the payout, or an FX hold
// ended. `reversed` is a payout that came back.
const STATUS_LABELS = [
  'requested',
  'reserved',
  'fx_hold',
  'payout_unknown',
  'paid✓',
  'paid?',
  'settled',
  'failed:refused',
  'failed:partner',
  'failed:fx_declined',
  'failed:fx_expired',
  'failed:ended',
  'reversed',
] as const;
type StatusLabel = (typeof STATUS_LABELS)[number];
const STATUSES: Readonly<Record<StatusLabel, ClaimStatus>> = {
  requested: { state: 'requested' },
  reserved: { state: 'reserved' },
  fx_hold: { state: 'fx_hold' },
  payout_unknown: { state: 'payout_unknown' },
  'paid✓': { state: 'paid', receiptVerified: true },
  'paid?': { state: 'paid', receiptVerified: false },
  settled: { state: 'settled' },
  'failed:refused': { state: 'failed', reason: 'reserve_refused' },
  'failed:partner': { state: 'failed', reason: 'partner_failed' },
  'failed:fx_declined': { state: 'failed', reason: 'fx_declined' },
  'failed:fx_expired': { state: 'failed', reason: 'fx_hold_expired' },
  'failed:ended': { state: 'failed', reason: 'ended_on_chain' },
  reversed: { state: 'reversed' },
};

// The spec has 12 event columns. `partner_paid(v)` carries `receiptVerified: v`; every row's cell
// for it is asserted for both values of `v`.
const EVENT_LABELS = [
  'reserved',
  'reserve_refused',
  'submit_unknown',
  'partner_paid',
  'partner_failed',
  'reconciled',
  'fx_hold',
  'reconfirmed',
  'fx_declined',
  'fx_hold_expired',
  'partner_reversed',
  'ended_on_chain',
] as const;
type EventLabel = (typeof EVENT_LABELS)[number];

const eventFor = (label: EventLabel, receiptVerified: boolean): ClaimEvent =>
  label === 'partner_paid' ? { type: label, receiptVerified } : { type: label };

/**
 * The spec (05b, section B). Each cell is what `transition(from, event)` must return:
 * - a status label: the claim moves there (`changed: true`)
 * - `paid(v)`: the claim moves to `paid` and the receipt flag is the event's `v`
 * - `verify`: `v ? paid✓ (moves) : noop` (an unsigned repeat never downgrades or upgrades)
 * - `noop`: repeat or stale event, `ok` with the same status and `changed: false`
 * - `illegal`: the event contradicts the state, `IllegalTransition`
 * - `receipt`: settling without a signed receipt, `ReceiptNotVerified`
 * Columns follow `EVENT_LABELS`.
 */
type Expected = StatusLabel | 'paid(v)' | 'verify' | 'noop' | 'illegal' | 'receipt';
// prettier-ignore
const MATRIX: Readonly<Record<StatusLabel, readonly Expected[]>> = {
  //                     reserved    reserve_refused   submit_unknown    partner_paid(v)  partner_failed    reconciled   fx_hold    reconfirmed  fx_declined           fx_hold_expired      partner_reversed  ended_on_chain
  requested:            ['reserved', 'failed:refused', 'illegal',        'illegal',       'illegal',        'illegal',   'illegal', 'illegal',   'illegal',            'illegal',           'illegal', 'illegal'],
  reserved:             ['noop',     'illegal',        'payout_unknown', 'paid(v)',       'failed:partner', 'illegal',   'fx_hold', 'noop',      'illegal',            'illegal',           'illegal', 'failed:ended'],
  fx_hold:              ['noop',     'illegal',        'illegal',        'illegal',       'illegal',        'illegal',   'noop',    'reserved',  'failed:fx_declined', 'failed:fx_expired', 'illegal', 'failed:ended'],
  payout_unknown:       ['noop',     'illegal',        'noop',           'paid(v)',       'failed:partner', 'illegal',   'noop',    'noop',      'illegal',            'illegal',           'illegal', 'failed:ended'],
  'paid?':              ['noop',     'illegal',        'noop',           'verify',        'illegal',        'receipt',   'noop',    'noop',      'illegal',            'illegal',           'reversed', 'illegal'],
  'paid✓':              ['noop',     'illegal',        'noop',           'noop',          'illegal',        'settled',   'noop',    'noop',      'illegal',            'illegal',           'reversed', 'illegal'],
  settled:              ['noop',     'illegal',        'noop',           'noop',          'illegal',        'noop',      'noop',    'noop',      'illegal',            'illegal',           'noop', 'illegal'],
  reversed:             ['noop',     'illegal',        'noop',           'noop',          'illegal',        'illegal',   'noop',    'noop',      'illegal',            'illegal',           'noop', 'illegal'],
  'failed:refused':     ['illegal',  'noop',           'illegal',        'illegal',       'illegal',        'illegal',   'illegal', 'illegal',   'illegal',            'illegal',           'illegal', 'illegal'],
  'failed:partner':     ['noop',     'illegal',        'noop',           'illegal',       'noop',           'illegal',   'noop',    'noop',      'illegal',            'illegal',           'illegal', 'illegal'],
  'failed:fx_declined': ['noop',     'illegal',        'illegal',        'illegal',       'illegal',        'illegal',   'noop',    'noop',      'noop',               'illegal',           'illegal', 'illegal'],
  'failed:fx_expired':  ['noop',     'illegal',        'illegal',        'illegal',       'illegal',        'illegal',   'noop',    'noop',      'illegal',            'noop',              'illegal', 'illegal'],
  'failed:ended':       ['noop',     'illegal',        'noop',           'illegal',       'illegal',        'illegal',   'noop',    'noop',      'illegal',            'illegal',           'illegal',        'noop'],
};

function expectedResult(
  status: ClaimStatus,
  event: ClaimEvent,
  cell: Expected,
): Result<TransitionOutcome, TransitionRejection> {
  const verified = event.type === 'partner_paid' && event.receiptVerified;
  if (cell === 'noop') return ok({ status, changed: false });
  if (cell === 'illegal') {
    return err({ kind: 'IllegalTransition', from: status.state, event: event.type });
  }
  if (cell === 'receipt') return err({ kind: 'ReceiptNotVerified' });
  if (cell === 'paid(v)') {
    return ok({ status: { state: 'paid', receiptVerified: verified }, changed: true });
  }
  if (cell === 'verify') {
    return verified
      ? ok({ status: STATUSES['paid✓'], changed: true })
      : ok({ status, changed: false });
  }
  return ok({ status: STATUSES[cell], changed: true });
}

const cases = STATUS_LABELS.flatMap((from) =>
  EVENT_LABELS.map((event, column) => {
    const cell = MATRIX[from][column];
    if (cell === undefined) throw new Error(`MATRIX row ${from} is missing column ${event}`);
    return { from, event, cell };
  }),
);

describe('transition: the 13 × 12 matrix', () => {
  it('has one row per status and one column per event', () => {
    expect(Object.keys(MATRIX).toSorted()).toEqual([...STATUS_LABELS].toSorted());
    for (const from of STATUS_LABELS) expect(MATRIX[from]).toHaveLength(EVENT_LABELS.length);
    expect(cases).toHaveLength(13 * 12);
  });

  it.each(cases)('T1 $from + $event → $cell', ({ from, event, cell }) => {
    const status = STATUSES[from];
    // partner_paid(v) is asserted for both values of v; the other events carry no flag.
    const flags = event === 'partner_paid' ? [true, false] : [false];
    for (const receiptVerified of flags) {
      const claimEvent = eventFor(event, receiptVerified);
      expect(transition(status, claimEvent)).toEqual(expectedResult(status, claimEvent, cell));
    }
  });
});

describe('transition: named cells of the matrix', () => {
  it('T2 a statement never settles a reversed payout: reconciled on reversed is IllegalTransition', () => {
    expect(transition(STATUSES.reversed, { type: 'reconciled' })).toEqual(
      err({ kind: 'IllegalTransition', from: 'reversed', event: 'reconciled' }),
    );
  });

  it.each(['failed:fx_declined', 'failed:fx_expired', 'failed:ended'] as const)(
    'T3 partner_paid on %s is IllegalTransition (money moved after the reserve was released)',
    (from) => {
      const status = STATUSES[from];
      for (const receiptVerified of [true, false]) {
        expect(transition(status, { type: 'partner_paid', receiptVerified })).toEqual(
          err({ kind: 'IllegalTransition', from: 'failed', event: 'partner_paid' }),
        );
      }
    },
  );

  it('T4 partner_reversed on settled is ok, unchanged: settled is final', () => {
    // `reverseClaim` records the reversal as a post-settlement adjustment instead.
    expect(transition(STATUSES.settled, { type: 'partner_reversed' })).toEqual(
      ok({ status: { state: 'settled' }, changed: false }),
    );
  });

  it('T5 marks exactly settled, failed and reversed as final', () => {
    expect(CLAIM_STATES.filter((state) => isFinal(state))).toEqual([
      'settled',
      'failed',
      'reversed',
    ]);
  });
});

const ALL_STATUSES = Object.values(STATUSES);
const ALL_EVENTS: readonly ClaimEvent[] = EVENT_LABELS.flatMap((label) =>
  label === 'partner_paid'
    ? [eventFor(label, true), eventFor(label, false)]
    : [eventFor(label, false)],
);

// Keyed on the whole status (receipt flag and failure reason included), so `paid?` and every
// `failed` path are explored too, not only the first variant of each state that turns up.
const statusKey = (status: ClaimStatus): string => JSON.stringify(status);

/** Breadth-first walk from `requested`, trying events in the given order. */
function reachable(events: readonly ClaimEvent[]): string[] {
  const seen = new Set<string>([statusKey(STATUSES.requested)]);
  let frontier: ClaimStatus[] = [STATUSES.requested];
  while (frontier.length > 0) {
    frontier = frontier.flatMap((status) =>
      events.flatMap((event) => {
        const result = transition(status, event);
        if (!result.ok || seen.has(statusKey(result.value.status))) return [];
        seen.add(statusKey(result.value.status));
        return [result.value.status];
      }),
    );
  }
  return [...seen].toSorted();
}

describe('transition: properties', () => {
  it('returns the same status object on every no-op, so callers can compare by reference', () => {
    const copied = ALL_STATUSES.flatMap((status) =>
      ALL_EVENTS.filter((event) => {
        const result = transition(status, event);
        return result.ok && !result.value.changed && result.value.status !== status;
      }),
    );
    expect(copied).toEqual([]);
  });

  it('never lets a later poll downgrade a verified receipt', () => {
    expect(transition(STATUSES['paid✓'], { type: 'partner_paid', receiptVerified: false })).toEqual(
      ok({ status: { state: 'paid', receiptVerified: true }, changed: false }),
    );
  });

  it('never leaves a final state', () => {
    const exits = ALL_STATUSES.filter((s) => isFinal(s.state)).flatMap((from) =>
      ALL_EVENTS.map((event) => transition(from, event)).filter(
        (result) => result.ok && result.value.status !== from,
      ),
    );
    expect(exits).toEqual([]);
  });

  it('reaches every status variant from `requested`, whatever the event order', () => {
    const all = ALL_STATUSES.map(statusKey).toSorted();
    expect(reachable(ALL_EVENTS)).toEqual(all);
    expect(reachable(ALL_EVENTS.toReversed())).toEqual(all);
  });
});

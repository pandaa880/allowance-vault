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
// `failed` by its path: the reserve was refused, or the partner failed the payout.
const STATUS_LABELS = [
  'requested',
  'reserved',
  'payout_unknown',
  'paid✓',
  'paid?',
  'settled',
  'failed:refused',
  'failed:partner',
] as const;
type StatusLabel = (typeof STATUS_LABELS)[number];
const STATUSES: Readonly<Record<StatusLabel, ClaimStatus>> = {
  requested: { state: 'requested' },
  reserved: { state: 'reserved' },
  payout_unknown: { state: 'payout_unknown' },
  'paid✓': { state: 'paid', receiptVerified: true },
  'paid?': { state: 'paid', receiptVerified: false },
  settled: { state: 'settled' },
  'failed:refused': { state: 'failed', reason: 'reserve_refused' },
  'failed:partner': { state: 'failed', reason: 'partner_failed' },
};

const EVENT_LABELS = [
  'reserved',
  'reserve_refused',
  'submit_unknown',
  'paid✓',
  'paid?',
  'partner_failed',
  'reconciled',
] as const;
type EventLabel = (typeof EVENT_LABELS)[number];
const EVENTS: Readonly<Record<EventLabel, ClaimEvent>> = {
  reserved: { type: 'reserved' },
  reserve_refused: { type: 'reserve_refused' },
  submit_unknown: { type: 'submit_unknown' },
  'paid✓': { type: 'partner_paid', receiptVerified: true },
  'paid?': { type: 'partner_paid', receiptVerified: false },
  partner_failed: { type: 'partner_failed' },
  reconciled: { type: 'reconciled' },
};

/**
 * The spec. Each cell is what `transition(from, event)` must return:
 * - a status label: the claim moves there (`changed: true`)
 * - `noop`: repeat or stale event, `ok` with the same status and `changed: false`
 * - `illegal`: the event contradicts the state, `IllegalTransition`
 * - `receipt`: settling without a signed receipt, `ReceiptNotVerified`
 * Columns follow `EVENT_LABELS`.
 */
type Expected = StatusLabel | 'noop' | 'illegal' | 'receipt';
// prettier-ignore
const MATRIX: Readonly<Record<StatusLabel, readonly Expected[]>> = {
  //                 reserved    reserve_refused   submit_unknown    paid✓      paid?      partner_failed    reconciled
  requested:        ['reserved', 'failed:refused', 'illegal',        'illegal', 'illegal', 'illegal',        'illegal'],
  reserved:         ['noop',     'illegal',        'payout_unknown', 'paid✓',   'paid?',   'failed:partner', 'illegal'],
  payout_unknown:   ['noop',     'illegal',        'noop',           'paid✓',   'paid?',   'failed:partner', 'illegal'],
  'paid✓':          ['noop',     'illegal',        'noop',           'noop',    'noop',    'illegal',        'settled'],
  'paid?':          ['noop',     'illegal',        'noop',           'paid✓',   'noop',    'illegal',        'receipt'],
  settled:          ['noop',     'illegal',        'noop',           'noop',    'noop',    'illegal',        'noop'],
  'failed:refused': ['illegal',  'noop',           'illegal',        'illegal', 'illegal', 'illegal',        'illegal'],
  'failed:partner': ['noop',     'illegal',        'noop',           'illegal', 'illegal', 'noop',           'illegal'],
};

function expectedResult(
  status: ClaimStatus,
  event: ClaimEvent,
  cell: Expected,
): Result<TransitionOutcome, TransitionRejection> {
  if (cell === 'noop') return ok({ status, changed: false });
  if (cell === 'illegal') {
    return err({ kind: 'IllegalTransition', from: status.state, event: event.type });
  }
  if (cell === 'receipt') return err({ kind: 'ReceiptNotVerified' });
  return ok({ status: STATUSES[cell], changed: true });
}

const cases = STATUS_LABELS.flatMap((from) =>
  EVENT_LABELS.map((event, column) => {
    const cell = MATRIX[from][column];
    if (cell === undefined) throw new Error(`MATRIX row ${from} is missing column ${event}`);
    return { from, event, cell };
  }),
);

describe('transition: full state × event matrix', () => {
  it('has one row per status and one column per event', () => {
    for (const from of STATUS_LABELS) expect(MATRIX[from]).toHaveLength(EVENT_LABELS.length);
  });

  it.each(cases)('$from + $event → $cell', ({ from, event, cell }) => {
    const status = STATUSES[from];
    expect(transition(status, EVENTS[event])).toEqual(expectedResult(status, EVENTS[event], cell));
  });
});

const ALL_STATUSES = Object.values(STATUSES);
const ALL_EVENTS = Object.values(EVENTS);

// Keyed on the whole status (receipt flag and failure reason included), so `paid?` and both
// `failed` paths are explored too, not only the first variant of each state that turns up.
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
    const noops = cases.filter(({ cell }) => cell === 'noop');
    const copied = noops.filter(({ from, event }) => {
      const result = transition(STATUSES[from], EVENTS[event]);
      return !result.ok || result.value.status !== STATUSES[from];
    });
    expect(noops).toHaveLength(19);
    expect(copied).toEqual([]);
  });

  it('never lets a later poll downgrade a verified receipt', () => {
    expect(transition(STATUSES['paid✓'], EVENTS['paid?'])).toEqual(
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

  it('marks only `settled` and `failed` as final in slice 1', () => {
    expect(CLAIM_STATES.filter(isFinal)).toEqual(['settled', 'failed']);
  });
});

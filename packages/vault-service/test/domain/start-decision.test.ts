// One fact at a time: every case differs from a claim that can be started in one thing only.
import { chainScope, ledgerClaimId } from '@allowance-vault/payout-workflow';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MAX_AGE_MS,
  startDecision,
  type RouteFacts,
  type StartFacts,
} from '../../src/domain/start-decision.js';
import { claimHistory, newAddress, START, TERMS } from '../support/history.js';

const claim = claimHistory();
type Route = Extract<RouteFacts, { kind: 'route' }>;
const route: Route = {
  kind: 'route',
  allowance: claim.allowance,
  partner: true,
  attester: TERMS.attester,
  destination: TERMS.settlement,
  active: true,
};

const GOOD: StartFacts = {
  claim,
  allowance: { trusted: true, ageMs: 1_000, rulesVersion: 1n },
  route,
  terms: TERMS,
  details: { confirmedRate: '8469' },
  periodCap: 500n,
  ledger: { state: null, failure: null, reserve: 0n, authorized: 0n, unused: 0n },
  workflow: 'none',
  nowMs: Number(START) * 1000,
};

const withClaim = (patch: Partial<StartFacts['claim']>): StartFacts => ({
  ...GOOD,
  claim: { ...claim, ...patch },
});
const withRoute = (patch: Partial<Route>): StartFacts => ({
  ...GOOD,
  route: { ...route, ...patch },
});
const withLedger = (patch: Partial<StartFacts['ledger']>, more: Partial<StartFacts> = {}) => ({
  ...GOOD,
  ...more,
  ledger: { ...GOOD.ledger, ...patch },
});
const withAllowance = (patch: Partial<StartFacts['allowance']>): StartFacts => ({
  ...GOOD,
  allowance: { ...GOOD.allowance, ...patch },
});
const approval = claim.approved ?? {
  slot: 0n,
  expiresAt: 0n,
  amount: 0n,
  billerHash: claim.billerHash,
};

const CASES: ReadonlyArray<readonly [string, string, StartFacts]> = [
  ['wait', 'not_approved', withClaim({ approved: null })],
  ['ignore', 'ended', withClaim({ ending: 'cancelled' })],
  ['needs_person', 'released_without_us', withClaim({ releasedSlot: 103n })],
  [
    'needs_person',
    'released_without_us',
    withLedger({ state: 'requested' }, { claim: { ...claim, releasedSlot: 103n } }),
  ],
  ['wait', 'closed_without_ending', withClaim({ closed: true })],
  ['needs_person', 'events_disagree', withClaim({ approved: { ...approval, amount: 121n } })],
  [
    'needs_person',
    'events_disagree',
    withClaim({ approved: { ...approval, billerHash: new Uint8Array(32) } }),
  ],
  ['wait', 'untrusted', withAllowance({ trusted: false })],
  ['wait', 'stale', withAllowance({ ageMs: MAX_AGE_MS })],
  ['wait', 'stale', withAllowance({ ageMs: null })],
  ['ignore', 'rules_changed', withAllowance({ rulesVersion: 2n })],
  ['ignore', 'past_expiry', { ...GOOD, nowMs: Number(approval.expiresAt) * 1000 }],
  ['wait', 'route_missing', { ...GOOD, route: { kind: 'missing' } }],
  ['needs_person', 'route_not_ours', { ...GOOD, route: { kind: 'not_ours' } }],
  ['needs_person', 'route_of_another_allowance', withRoute({ allowance: newAddress() })],
  ['ignore', 'wallet_route', withRoute({ partner: false })],
  ['ignore', 'route_disabled', withRoute({ active: false })],
  ['ignore', 'foreign_attester', withRoute({ attester: newAddress() })],
  ['needs_person', 'foreign_destination', withRoute({ destination: newAddress() })],
  ['wait', 'no_details', { ...GOOD, details: null }],
  ['needs_person', 'history_incomplete', { ...GOOD, periodCap: null }],
  ['wait', 'no_room', withLedger({ authorized: 500n, unused: 119n })],
  ['ignore', 'in_progress', { ...GOOD, workflow: 'running' }],
  ['needs_person', 'workflow_stopped', { ...GOOD, workflow: 'closed' }],
  ['needs_person', 'workflow_stopped', withLedger({ state: 'reserved', reserve: 120n })],
  [
    'needs_person',
    'workflow_stopped',
    withLedger({ state: 'payout_unknown', reserve: 120n }, { workflow: 'closed' }),
  ],
  [
    'needs_person',
    'workflow_stopped',
    withLedger({ state: 'paid', reserve: 120n }, { workflow: 'closed' }),
  ],
  // The status is final before the reserve is returned: a stopped run can leave it set aside.
  [
    'needs_person',
    'workflow_stopped',
    withLedger({ state: 'failed', reserve: 120n }, { workflow: 'closed' }),
  ],
  ['needs_person', 'workflow_stopped', withLedger({ state: 'reserved' })],
  [
    'ignore',
    'in_progress',
    withLedger({ state: 'reserved', reserve: 120n }, { workflow: 'running' }),
  ],
  ['ignore', 'finished', withLedger({ state: 'paid' }, { workflow: 'closed' })],
  ['ignore', 'finished', withLedger({ state: 'settled' })],
  ['ignore', 'finished', withLedger({ state: 'failed', failure: 'partner_failed' })],
  // Nothing was sent for a claim the vault still holds approved: someone has to look.
  ['needs_person', 'reserve_refused', withLedger({ state: 'failed', failure: 'reserve_refused' })],
  ['needs_person', 'cap_too_large', { ...GOOD, periodCap: 9_223_372_036_854_775_808n }],
  [
    'needs_person',
    'events_disagree',
    withClaim({ approved: { ...approval, billerHash: claim.billerHash.slice(0, 31) } }),
  ],
  [
    'needs_person',
    'released_without_us',
    { ...withClaim({ releasedSlot: 103n }), route: { kind: 'missing' } },
  ],
  [
    'ignore',
    'foreign_attester',
    { ...withRoute({ attester: newAddress() }), claim: { ...claim, releasedSlot: 103n } },
  ],
  ['ignore', 'finished', withLedger({ state: 'reversed' })],
];

const indexes = (cases: ReadonlyArray<unknown>) => cases.map((_case, index) => index);

describe('startDecision', () => {
  it('starts a claim with everything in order, with the workflow input', () => {
    expect(startDecision(GOOD)).toEqual({
      kind: 'start',
      input: {
        claim: {
          claimId: ledgerClaimId(claim.address),
          scope: chainScope(claim.allowance, 3n),
          currency: 'USDC',
          amount: '120',
        },
        confirmedRatePaisePerUsdc: '8469',
        chain: { claimAddress: claim.address, periodCap: '500' },
      },
    });
  });

  it.each(CASES)('%s: %s', (kind, reason, facts) => {
    expect(startDecision(facts)).toEqual({ kind, reason });
  });

  it('ignores a wallet claim that released, which never goes through us', () => {
    const paidOut = { ...withRoute({ partner: false }), claim: { ...claim, releasedSlot: 103n } };
    expect(startDecision(paidOut)).toEqual({ kind: 'ignore', reason: 'wallet_route' });
  });

  it('starts at the edges', () => {
    const edges = [
      withAllowance({ ageMs: MAX_AGE_MS - 1 }),
      { ...GOOD, nowMs: Number(approval.expiresAt) * 1000 - 1 },
      withLedger({ state: 'requested', authorized: 500n, unused: 120n }),
      // Its own reserve is not counted against it.
      withLedger({ state: 'requested', reserve: 120n, authorized: 500n, unused: 0n }),
      // A raise of the cap is funded before the reserve.
      withLedger({ authorized: 100n, unused: 0n }),
    ];
    for (const facts of edges) expect(startDecision(facts).kind).toBe('start');
  });

  it('reports a refused reserve only while the claim is still approved', () => {
    const refused = withLedger({ state: 'failed', failure: 'reserve_refused' });
    const ended = { ...refused, claim: { ...claim, ending: 'cancelled' as const } };
    expect(startDecision(ended)).toEqual({ kind: 'ignore', reason: 'finished' });
  });

  it('starts only when every condition holds, whatever is changed', () => {
    // Differences that must not matter, mixed with those that must.
    const harmless: ReadonlyArray<StartFacts> = [
      withAllowance({ ageMs: 0 }),
      withAllowance({ ageMs: MAX_AGE_MS - 1 }),
      { ...GOOD, nowMs: Number(approval.expiresAt) * 1000 - 1 },
      { ...GOOD, periodCap: 9_223_372_036_854_775_807n },
      { ...GOOD, details: { confirmedRate: '1' } },
      withLedger({ state: 'requested' }),
      withLedger({ authorized: 500n, unused: 120n }),
      withLedger({ state: 'requested', reserve: 120n, authorized: 500n }),
    ];
    let started = 0;
    fc.assert(
      fc.property(
        fc.subarray(indexes(harmless)),
        fc.oneof(fc.constant([]), fc.subarray(indexes(CASES))),
        (edges, breaks) => {
          let facts: StartFacts = GOOD;
          for (const index of edges) facts = overlay(facts, harmless[index] ?? GOOD);
          for (const index of breaks) facts = overlay(facts, CASES[index]?.[2] ?? GOOD);
          const starts = startDecision(facts).kind === 'start';
          if (starts) started += 1;
          expect(starts).toBe(holds(facts));
        },
      ),
      { numRuns: 2_000 },
    );
    expect(started).toBeGreaterThan(500);
  });
});

type Fields = Record<string, unknown>;
const isPlain = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !(value instanceof Uint8Array);

/** What `changed` says differently from the good facts, laid over `base`. */
function merge(base: unknown, good: unknown, changed: unknown): unknown {
  if (changed === good) return base;
  if (!isPlain(changed) || !isPlain(good) || !isPlain(base)) return changed;
  const keys = new Set([...Object.keys(base), ...Object.keys(changed)]);
  return Object.fromEntries(
    [...keys].map((key) => [key, merge(base[key], good[key], changed[key])]),
  );
}
const isFacts = (value: unknown): value is StartFacts => isPlain(value) && 'claim' in value;
function overlay(base: StartFacts, changed: StartFacts): StartFacts {
  const merged = merge(base, GOOD, changed);
  if (!isFacts(merged)) throw new Error('not the facts of a claim');
  return merged;
}

/** The brief's conditions, written out a second time. */
function holds({ claim: c, allowance, route: r, ledger, ...facts }: StartFacts): boolean {
  const { approved } = c;
  if (approved === null || c.ending !== null || c.releasedSlot !== null || c.closed) return false;
  const sameHash =
    approved.billerHash.length === c.billerHash.length &&
    approved.billerHash.every((b, i) => b === c.billerHash[i]);
  if (approved.amount !== c.amount || !sameHash) return false;
  if (!allowance.trusted || allowance.ageMs === null || allowance.ageMs >= 15 * 60_000)
    return false;
  if (allowance.rulesVersion !== c.rulesVersion) return false;
  if (facts.nowMs >= Number(approved.expiresAt) * 1000) return false;
  if (r.kind !== 'route' || r.allowance !== c.allowance || !r.partner || !r.active) return false;
  if (r.attester !== facts.terms.attester || r.destination !== facts.terms.settlement) return false;
  if (facts.details === null || facts.periodCap === null || facts.workflow !== 'none') return false;
  if (facts.periodCap > 9_223_372_036_854_775_807n) return false;
  if (ledger.state !== null && ledger.state !== 'requested') return false;
  const growth = facts.periodCap > ledger.authorized ? facts.periodCap - ledger.authorized : 0n;
  return ledger.reserve > 0n || ledger.unused + growth >= c.amount;
}

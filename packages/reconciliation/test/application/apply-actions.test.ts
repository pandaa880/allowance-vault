import { describe, expect, it } from 'vitest';
import { applyActions, reconcileAndAct } from '../../src/application/apply-actions.js';
import { exitCodeFor, type Action } from '../../src/domain/plan-actions.js';
import { toJson, toMarkdown } from '../../src/domain/render.js';

const CLAIM = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';

const settle = (claimId: string): Action => ({ type: 'settle', claimId, payoutId: 'po_1' });
const reverse: Action = {
  type: 'start_reversal',
  claimId: OTHER,
  payoutId: 'po_2',
  reason: 'bank_return',
};

const changed = (value: boolean) => ({
  ok: true as const,
  value: { status: { state: 'settled' as const }, changed: value },
});

/** Ledger and starter that record every call. */
function spies() {
  const calls: unknown[] = [];
  return {
    calls,
    ledger: {
      applyClaimEvent: async (...args: unknown[]) => {
        calls.push(args);
        return changed(true);
      },
    },
    startReversal: async (input: unknown) => {
      calls.push(input);
      return 'started' as const;
    },
  };
}

const line = {
  type: 'payout' as const,
  payoutId: 'po_1',
  reference: CLAIM,
  amount: 5n,
  currency: 'USDC',
  at: 10,
};

const reading = {
  source: { statement: async () => [line] },
  reader: {
    claimFacts: async () => [
      {
        record: { claimId: CLAIM, scope: 'p', currency: 'USDC' as const, amount: 5n },
        status: { state: 'paid' as const, receiptVerified: true },
        payouts: [{ payoutId: 'po_1', bookedAt: 10 }],
        refunds: [],
      },
    ],
  },
  now: () => 1_000_000,
};

/** A ledger read for claim `OTHER`, with or without the refund of `po_2`. */
const refunds = (booked: boolean) => ({
  claimFacts: async () => [
    {
      record: { claimId: OTHER, scope: 'p', currency: 'USDC' as const, amount: 5n },
      status: { state: 'paid' as const, receiptVerified: true },
      payouts: [],
      refunds: booked ? [{ payoutId: 'po_2', bookedAt: 10 }] : [],
    },
  ],
});

describe('apply actions', () => {
  it('A1 the default run lists what it would do and calls nothing', async () => {
    const s = spies();
    const run = await reconcileAndAct(
      { ...reading, ledgerWriter: s.ledger, startReversal: s.startReversal },
      { from: 0, to: 100 },
    );
    expect(run.actions).toEqual([settle(CLAIM)]);
    expect(s.calls).toEqual([]);
    expect(toJson(run.report, run.actions)).toContain('"outcome": "planned"');
    expect(toMarkdown(run.report, run.actions)).toContain(`| settle | ${CLAIM} | po_1 | planned |`);
  });

  it('A12 a refusal and a throw are listed, the others still run, exit code non-zero', async () => {
    const results = await applyActions([settle(CLAIM), settle(OTHER), reverse], {
      reader: refunds(false),
      ledger: {
        applyClaimEvent: async (claimId) =>
          claimId === CLAIM ? { ok: false, error: { kind: 'ReceiptNotVerified' } } : changed(false),
      },
      startReversal: async () => {
        throw new Error('temporal is down');
      },
    });
    expect(results).toEqual([
      { ...settle(CLAIM), outcome: 'failed', failure: 'ReceiptNotVerified' },
      { ...settle(OTHER), outcome: 'already' },
      { ...reverse, outcome: 'failed', failure: 'temporal is down' },
    ]);
    expect(exitCodeFor(results)).toBe(1);
    expect(exitCodeFor(results.slice(1, 2))).toBe(0);
  });
});

const apply = (state: 'running' | 'completed', booked: boolean) =>
  applyActions([reverse], {
    ledger: spies().ledger,
    reader: refunds(booked),
    startReversal: async () => state,
  });

describe('a reversal workflow that already exists', () => {
  it('A7 running is already', async () => {
    expect(await apply('running', false)).toMatchObject([{ outcome: 'already' }]);
  });

  it('A7 completed with the refund booked is already', async () => {
    expect(await apply('completed', true)).toMatchObject([{ outcome: 'already' }]);
  });

  it('A7 completed with no refund in the ledger is a failure', async () => {
    const results = await apply('completed', false);
    expect(results).toMatchObject([
      { outcome: 'failed', failure: 'reversal workflow completed but no refund is booked' },
    ]);
    expect(exitCodeFor(results)).toBe(1);
  });
});

describe('statement lines past the window', () => {
  it('A1 are dropped before the ledger is read', async () => {
    let asked: readonly string[] = [];
    const s = spies();
    await reconcileAndAct(
      {
        source: { statement: async () => [{ ...line, at: 100 }] },
        reader: {
          claimFacts: async ({ claimIds }) => {
            asked = claimIds;
            return [];
          },
        },
        now: () => 1_000_000,
        ledgerWriter: s.ledger,
        startReversal: s.startReversal,
      },
      { from: 0, to: 100 },
    );
    expect(asked).toEqual([]);
  });
});

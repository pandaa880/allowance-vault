import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { gatherReconciliation } from '../../src/application/run-reconciliation.js';
import type { ChainAllowance, ChainClaim } from '../../src/domain/chain.js';
import { compareChain } from '../../src/domain/compare-chain.js';
import { planActions } from '../../src/domain/plan-actions.js';
import { toJson, toMarkdown } from '../../src/domain/render.js';
import { LIVES, NOW, sidesOf, together, WINDOW, type Life, type Sides } from '../support/lives.js';

/** The whole comparison, with the three sides held in memory. */
function reconciled(sides: readonly Sides[], allowance: Partial<ChainAllowance> = {}) {
  const { facts, ledger, lines } = together(sides);
  const allowances = facts.allowances.map((a) => ({ ...a, ...allowance }));
  const reader = {
    claimFacts: async ({ claimIds }: { claimIds: readonly string[] }) =>
      ledger.filter((claim) => claimIds.includes(claim.record.claimId) || claim.payouts.length > 0),
  };
  return gatherReconciliation(
    {
      source: { statement: async () => lines },
      ledger: reader,
      now: () => NOW,
      chain: {
        source: { facts: async () => ({ ...facts, allowances }) },
        ledger: { claimsByScope: async () => ledger },
      },
    },
    WINDOW,
  );
}

const actionsOf = async (sides: readonly Sides[], allowance: Partial<ChainAllowance> = {}) => {
  const { report, holds } = await reconciled(sides, allowance);
  return planActions(report, holds);
};

function chainFindings(sides: Sides) {
  const { facts, ledger, lines } = together([sides]);
  // A claim the chain does not show still belongs to a proven allowance.
  return compareChain({ chain: facts, ledger, lines, window: WINDOW }).findings;
}
const kinds = (sides: Sides) => chainFindings(sides).map((f) => f.kind);

const onChain = (sides: Sides, change: Partial<ChainClaim>): Sides => ({
  ...sides,
  chain: sides.chain && { ...sides.chain, ...change },
});
const inLedger = (sides: Sides, change: Partial<NonNullable<Sides['ledger']>>): Sides => ({
  ...sides,
  ledger: sides.ledger && { ...sides.ledger, ...change },
});

describe('a claim whose three sides agree', () => {
  it.each(LIVES)('is clean after the life `%s`', async (life) => {
    const { report } = await reconciled([sidesOf(life)]);
    expect(report.findings.filter((f) => f.kind !== 'ready_to_settle')).toEqual([]);
    expect(report.clean).toBe(true);
    expect(report.chain).toEqual({ walletClaims: life === 'wallet' ? 1 : 0 });
  });
});

/** Each is a clean case with one fact changed, the thing that happened at `at`. */
const CASES: ReadonlyArray<readonly [string, (at: number) => Sides, readonly string[]]> = [
  [
    'the ledger never booked the payout',
    (at) =>
      inLedger(sidesOf('paid', 5n, at), {
        status: { state: 'reserved' },
        payouts: [],
        reserve: 5n,
      }),
    ['released_not_booked'],
  ],
  [
    'the ledger does not know a released claim',
    (at) => ({ ...sidesOf('paid', 5n, at), ledger: null }),
    ['released_not_booked'],
  ],
  [
    'the chain shows no release',
    (at) => onChain(sidesOf('paid', 5n, at), { releasedAt: null }),
    ['booked_not_released'],
  ],
  [
    'the partner has no payout',
    (at) => ({ ...sidesOf('paid', 5n, at), lines: [] }),
    ['captured_not_at_partner'],
  ],
  [
    'the partner lists nothing for a confirmed payout',
    (at) => ({ ...sidesOf('confirmed', 5n, at), lines: [] }),
    ['captured_not_at_partner', 'confirmed_not_at_partner'],
  ],
  [
    'the chain holds another amount',
    (at) => onChain(sidesOf('paid', 5n, at), { amount: 6n }),
    ['chain_amount_mismatch'],
  ],
  [
    'the USDC came back and the ledger counts it spent',
    (at) => onChain(sidesOf('paid', 5n, at), { refundedAt: at + 500 }),
    ['refund_not_booked'],
  ],
  [
    'the ledger booked a refund the chain does not show',
    (at) => onChain(sidesOf('reversed', 5n, at), { refundedAt: null }),
    ['refund_not_on_chain'],
  ],
  [
    'the claim ended and the reserve is still held',
    (at) => inLedger(sidesOf('ended', 5n, at), { status: { state: 'reserved' }, reserve: 5n }),
    ['reserve_after_ending'],
  ],
  [
    'the partner declared a paid payout failed',
    (at) => onChain(sidesOf('paid', 5n, at), { payoutFailedAt: at + 300 }),
    ['payout_failed_on_chain'],
  ],
  [
    'the USDC came back and the reserve is still held',
    (at) => inLedger(sidesOf('failed_refunded', 5n, at), { reserve: 5n }),
    ['released_not_booked', 'refund_not_booked'],
  ],
  [
    'the ledger booked a refund for a claim that took nothing',
    (at) =>
      inLedger(sidesOf('ended', 5n, at), {
        refunds: [{ payoutId: 'po_never', bookedAt: at + 600 }],
      }),
    ['refund_not_on_chain'],
  ],
];

describe('each difference', () => {
  it.each(CASES)('%s', (_name, make, expected) => {
    expect(kinds(make(1_000))).toEqual(expected);
  });

  it('names the claim, its address, and the chain`s amount and state', () => {
    const sides = onChain(sidesOf('paid'), { amount: 6n });
    expect(chainFindings(sides)).toEqual([
      expect.objectContaining({
        claimId: sides.chain?.claimId,
        claimAddress: sides.chain?.claimAddress,
        chainAmount: 6n,
        chainState: 'released',
        ledgerAmount: 1_234_567n,
        statementAmount: 1_234_567n,
      }),
    ]);
  });

  it('is found however old the claim is', async () => {
    const { facts, ledger } = together([sidesOf('paid', 5n, 1_000)]);
    const window = { from: 500_000, to: WINDOW.to };
    const found = compareChain({ chain: facts, ledger, lines: [], window }).findings;
    expect(found.map((f) => f.kind)).toEqual(['captured_not_at_partner']);
  });

  it.each(['payout', 'reserve'] as const)(
    'reports a ledger claim with a %s that the chain does not know',
    (held) => {
      const paid = sidesOf('paid', 5n);
      const sides =
        held === 'payout'
          ? paid
          : inLedger(paid, { status: { state: 'reserved' }, payouts: [], reserve: 5n });
      const { facts, ledger, lines } = together([sides]);
      const without = { ...facts, claims: [] };
      const found = compareChain({ chain: without, ledger, lines, window: WINDOW }).findings;
      expect(found).toEqual([
        expect.objectContaining({ kind: 'booked_not_released', chainState: 'unknown' }),
      ]);
    },
  );

  it('keeps amounts above 2^53 through JSON', async () => {
    const amount = 2n ** 62n + 1n;
    const { report } = await reconciled([
      onChain(sidesOf('paid', amount), { amount: amount + 2n }),
    ]);
    expect(toJson(report)).toContain(`"chainAmount": "${amount + 2n}"`);
    expect(toJson(report)).toContain(`"ledgerAmount": "${amount}"`);
    expect(toMarkdown(report, [])).toContain(`${amount + 2n}`);
    expect(toMarkdown(report, [])).toContain('Claim address');
  });
});

describe('the window', () => {
  it.each(CASES)('%s: nothing when it happens at the end or after', (_name, make) => {
    expect(kinds(make(WINDOW.to))).toEqual([]);
    expect(kinds(make(WINDOW.to + 5_000))).toEqual([]);
  });

  /** How long after the claim was asked for the last expected difference happens. */
  const TRIGGER_AFTER = [200, 200, 300, 200, 400, 100, 500, 600, 400, 300, 400, 600];

  it.each(CASES.map(([name, make, expected], i) => [name, make, expected, TRIGGER_AFTER[i] ?? 0]))(
    '%s: exactly at the end is inside no window, 1 ms before it is',
    (_name, make, expected, after) => {
      const { facts, ledger, lines } = together([make(1_000)]);
      const found = (to: number) =>
        compareChain({ chain: facts, ledger, lines, window: { from: 0, to } }).findings.map(
          (f) => f.kind,
        );
      expect(found(1_000 + after)).not.toContain(expected.at(-1));
      expect(found(1_000 + after + 1)).toContain(expected.at(-1));
    },
  );

  it('does not read a statement line made exactly at the end', () => {
    const { facts, ledger, lines } = together([sidesOf('paid', 5n, 1_000)]);
    const atEnd = lines.map((line) => ({ ...line, amount: 6n, at: WINDOW.to }));
    const found = compareChain({ chain: facts, ledger, lines: atEnd, window: WINDOW }).findings;
    // Only that there is no payout inside the window.
    expect(found.map((f) => f.kind)).toEqual(['captured_not_at_partner']);
  });

  it('is satisfied by what was booked after the end', () => {
    const sides = sidesOf('paid', 5n, 1_000);
    const late = inLedger(sides, { payouts: [{ payoutId: 'po_late', bookedAt: WINDOW.to + 5 }] });
    expect(kinds(late)).toEqual([]);
  });

  it('does not take a return booked after the end for a refund that never came', () => {
    const sides = sidesOf('failed_refunded', 5n, 1_000);
    const late = onChain(inLedger(sides, { returnedAt: WINDOW.to + 5 }), { refundedAt: null });
    // The release is still before the end, and nothing shows for it.
    expect(kinds(late)).toEqual(['released_not_booked', 'captured_not_at_partner']);
  });
});

describe('an allowance whose events are not proven', () => {
  it.each([
    ['untrusted', { trusted: false }],
    ['never matched', { matchedAt: null }],
    ['matched before the window`s end', { matchedAt: WINDOW.to - 1 }],
    ['matched exactly at the window`s end', { matchedAt: WINDOW.to }],
  ])('%s: chain_behind once, and no action', async (_name, allowance) => {
    const address = sidesOf('paid').chain?.allowance ?? '';
    const broken = onChain(sidesOf('paid', 5n, 1_000, address), { releasedAt: null });
    const sides = [sidesOf('paid', 7n, 1_000, address), broken];

    const { report, holds } = await reconciled(sides, allowance);

    expect(report.findings.filter((f) => f.kind === 'chain_behind')).toEqual([
      { kind: 'chain_behind', claimId: '', payoutId: '', allowance: address },
    ]);
    expect(report.findings.map((f) => f.kind).toSorted()).toEqual([
      'chain_behind',
      'ready_to_settle',
      'ready_to_settle',
    ]);
    expect(report.clean).toBe(false);
    expect(planActions(report, holds)).toEqual([]);
  });

  it('starts no reversal either', async () => {
    const sides = inLedger(sidesOf('reversed'), {
      status: { state: 'paid', receiptVerified: true },
      refunds: [],
    });
    expect(await actionsOf([sides], { trusted: false })).toEqual([]);
  });
});

describe('actions', () => {
  it('settles a claim all three sides agree on', async () => {
    const sides = sidesOf('paid');
    expect(await actionsOf([sides])).toEqual([
      {
        type: 'settle',
        claimId: sides.chain?.claimId,
        payoutId: sides.ledger?.payouts[0]?.payoutId,
        claimAddress: sides.chain?.claimAddress,
      },
    ]);
  });

  it.each([
    ['lacks the release', { releasedAt: null }],
    ['shows a refund', { refundedAt: 1_500 }],
    ['shows a refund after the window', { refundedAt: WINDOW.to + 5 }],
    ['shows the payout failed after the window', { payoutFailedAt: WINDOW.to + 5 }],
    ['holds another amount', { amount: 1n }],
  ])('does not settle when the chain %s', async (_name, change) => {
    expect(await actionsOf([onChain(sidesOf('paid'), change)])).toEqual([]);
  });

  it('does not settle a claim the chain does not know', async () => {
    const sides = sidesOf('paid');
    expect(await actionsOf([{ ...sides, chain: null }])).toEqual([]);
  });

  it('starts a missed reversal with the claim`s address, before the refund shows', async () => {
    const sides = sidesOf('reversed');
    const missed = onChain(
      inLedger(sides, { status: { state: 'paid', receiptVerified: true }, refunds: [] }),
      { refundedAt: null },
    );
    expect(await actionsOf([missed])).toEqual([
      expect.objectContaining({
        type: 'start_reversal',
        claimAddress: sides.chain?.claimAddress,
      }),
    ]);
  });

  it('settles only what was released in the window, with one amount everywhere', async () => {
    const sides = sidesOf('paid');
    expect(await actionsOf([sides])).toMatchObject([{ type: 'settle' }]);

    // A chain clock ahead of ours: too late for a finding, and still no agreement.
    const late = { requestedAt: WINDOW.to + 1_000, releasedAt: WINDOW.to + 2_000 };
    expect(await actionsOf([onChain(sides, late)])).toEqual([]);
    expect(await actionsOf([onChain(sides, { ...late, amount: 6n })])).toEqual([]);
  });

  it('does not settle a claim both others hold in another currency', async () => {
    const sides = sidesOf('paid');
    const record = sides.ledger && { ...sides.ledger.record, currency: 'INR' as const };
    const inInr = {
      ...inLedger(sides, record ? { record } : {}),
      lines: sides.lines.map((line) => ({ ...line, currency: 'INR' })),
    };
    expect(await actionsOf([inInr])).toEqual([]);
  });

  it('sees any refund of a claim the chain does not show', () => {
    const refunds = [
      { payoutId: 'po_2', bookedAt: WINDOW.to + 10 },
      { payoutId: 'po_1', bookedAt: 1_500 },
    ];
    const unknown = { ...inLedger(sidesOf('reversed'), { refunds }), chain: null };
    expect(kinds(unknown)).toContain('refund_not_on_chain');
  });

  it('starts a missed reversal whose refund already shows, and only that', async () => {
    const sides = sidesOf('reversed');
    const missed = inLedger(sides, {
      status: { state: 'paid', receiptVerified: true },
      refunds: [],
    });
    expect(await actionsOf([missed])).toMatchObject([
      { type: 'start_reversal', claimAddress: sides.chain?.claimAddress },
    ]);
    // Without the partner's reversal line, or with another amount, nothing explains the refund.
    const unexplained = { ...missed, lines: missed.lines.filter((l) => l.type === 'payout') };
    expect(await actionsOf([unexplained])).toEqual([]);
    expect(await actionsOf([onChain(missed, { amount: 7n })])).toEqual([]);
  });
});

/** One way each to make one side disagree, and the lives it applies to. */
const CHANGES: ReadonlyArray<readonly [string, readonly Life[], (sides: Sides) => Sides]> = [
  [
    'chain: no release',
    ['paid', 'confirmed', 'settled'],
    (s) => onChain(s, { releasedAt: null, confirmedAt: null }),
  ],
  [
    'chain: another amount',
    ['paid', 'confirmed', 'settled', 'failed_refunded', 'reversed', 'declined', 'ended'],
    (s) => onChain(s, { amount: (s.chain?.amount ?? 0n) + 1n }),
  ],
  ['chain: a refund', ['paid', 'confirmed', 'settled'], (s) => onChain(s, { refundedAt: 2_000 })],
  ['chain: no refund', ['failed_refunded', 'reversed'], (s) => onChain(s, { refundedAt: null })],
  [
    'ledger: no claim',
    ['paid', 'confirmed', 'settled', 'failed_refunded', 'reversed'],
    (s) => ({ ...s, ledger: null }),
  ],
  [
    'ledger: nothing booked',
    ['paid', 'confirmed', 'settled', 'reversed'],
    (s) =>
      inLedger(s, {
        status: { state: 'reserved' },
        payouts: [],
        refunds: [],
        reserve: s.ledger?.record.amount ?? 0n,
      }),
  ],
  [
    'ledger: reserve held after the end',
    ['failed_refunded', 'declined', 'ended'],
    (s) => inLedger(s, { reserve: s.ledger?.record.amount ?? 0n }),
  ],
  ['statement: no lines', ['paid', 'confirmed', 'settled'], (s) => ({ ...s, lines: [] })],
  [
    'statement: another amount',
    ['paid', 'confirmed', 'settled', 'reversed'],
    (s) => ({ ...s, lines: s.lines.map((line) => ({ ...line, amount: line.amount + 1n })) }),
  ],
  [
    'statement: a payout for a claim with none',
    ['failed_refunded', 'declined_waiting', 'declined', 'ended'],
    (s) => ({
      ...s,
      lines: [
        {
          type: 'payout',
          payoutId: 'po_extra',
          reference: s.chain?.claimAddress ?? '',
          amount: s.chain?.amount ?? 1n,
          currency: 'USDC',
          at: 2_000,
        },
      ],
    }),
  ],
];

const life = fc.record({
  life: fc.constantFrom(...LIVES),
  amount: fc.bigInt({ min: 1n, max: 2n ** 62n }),
  at: fc.integer({ min: 1_000, max: 500_000 }),
});

describe('random claim lives', () => {
  it('are clean when the three sides are derived from the same lives', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(life, { maxLength: 8 }), async (lives) => {
        const sides = lives.map((l) => sidesOf(l.life, l.amount, l.at));
        expect((await reconciled(sides)).report.clean).toBe(true);
      }),
    );
  });

  it('are not clean after one side is changed in one way', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(life, { maxLength: 5 }),
        fc.constantFrom(...CHANGES),
        life,
        fc.nat(),
        async (others, [, lives, change], target, pick) => {
          const chosen = lives[pick % lives.length] ?? 'paid';
          const changed = change(sidesOf(chosen, target.amount, target.at));
          const sides = others.map((l) => sidesOf(l.life, l.amount, l.at));
          expect((await reconciled([...sides, changed])).report.clean).toBe(false);
        },
      ),
      { numRuns: 500 },
    );
  });

  it.each(CHANGES.flatMap(([name, lives, change]) => lives.map((l) => [name, l, change] as const)))(
    '%s, in the life `%s`, is not clean',
    async (_name, chosen, change) => {
      expect((await reconciled([change(sidesOf(chosen))])).report.clean).toBe(false);
    },
  );
});

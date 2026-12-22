import * as fc from 'fast-check';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ClaimEvent } from '../../src/domain/claim-lifecycle.js';
import { ADJUSTMENT_REASONS } from '../../src/domain/claims.js';
import { createPgLedger, createPgPool, migrate } from '../../src/index.js';
import { checkStep, newRows, snapshot, type Snapshot } from '../support/command-checks.js';
import {
  CLAIMS,
  freshCall,
  newWorld,
  PERIODS,
  type Call,
  type Op,
  type Outcome,
  type Past,
  type SimpleOp,
  type World,
} from '../support/command-world.js';
import { databaseUrl } from '../support/db.js';

/**
 * F1-F8 (L1, L2, L4) after every step of random `fc.commands` sequences against the real ledger.
 * Some claims start part-way through their life (a random prefix of ordinary calls), so the random
 * part reaches reversals and FX records often enough. A failure prints the seed, path and shrunk
 * commands; replay with `PROPERTY_SEED` and fast-check's `path`. `PROPERTY_STATS=1` prints how often
 * each call succeeded.
 */

const SEED = Number(process.env['PROPERTY_SEED'] ?? 20_261_222);
const NUM_RUNS = 50;
const MAX_COMMANDS = 50;
const TIMEOUT = 120_000;
/** Below the test timeout, so a slow shrink still prints the best counterexample found. */
const SHRINK_LIMIT = 90_000;

let pool: Pool;
let ledger: ReturnType<typeof createPgLedger>;

beforeAll(async () => {
  pool = createPgPool(databaseUrl);
  await migrate(pool);
  ledger = createPgLedger(pool);
});
afterAll(async () => {
  await pool.end();
});

const stats = new Map<string, Record<Outcome, number>>();
const count = (name: string, outcome: Outcome): void => {
  const seen = stats.get(name) ?? { applied: 0, noop: 0, refused: 0 };
  seen[outcome] += 1;
  stats.set(name, seen);
};

interface Real {
  readonly world: World;
  /** Per period, what the accepted `fund` calls added up to. */
  readonly funded: bigint[];
  state: Snapshot;
}

/** One call to make in this step, and how its outcome is judged. */
interface Attempt {
  readonly run: () => Promise<Outcome>;
  readonly settle: (outcome: Outcome) => void;
}

/** A first-time call: it joins the history, and an accepted `fund` counts towards its period. */
function firstAttempt(real: Real, call: Call, onApplied: () => void): Attempt {
  const past: Past = { call, recorded: false, onApplied };
  real.world.history.push(past);
  return {
    run: call.run,
    settle: (outcome) => {
      count(call.name, outcome);
      // Events carry no identity of their own, so a later repeat may be a new move.
      past.recorded ||= outcome !== 'refused' && call.conflict !== undefined;
      if (outcome === 'applied') onApplied();
    },
  };
}

/** F6: a repeat of an accepted call replays; another body under its identity is refused. */
function repeatAttempt(
  real: Real,
  op: 'duplicate' | 'conflict',
  back: number,
): Attempt | undefined {
  const { history } = real.world;
  const past = history[history.length - 1 - (back % Math.max(history.length, 1))];
  if (!past) return undefined;
  const { call, recorded, onApplied } = past;
  // A conflict needs something accepted to conflict with.
  const run = op === 'duplicate' ? call.run : recorded ? call.conflict : undefined;
  if (!run) return undefined;
  const detectable = call.conflictDetectable?.(real.state.rows) ?? true;
  return {
    run,
    settle: (outcome) => {
      if (!recorded) {
        // Never accepted, so this is in effect a first call (it may succeed now).
        count(`${op} of an unaccepted call`, outcome);
        past.recorded ||= outcome !== 'refused' && call.conflict !== undefined;
        if (outcome === 'applied') onApplied();
        return;
      }
      count(op, outcome);
      if (op === 'duplicate') {
        expect(outcome, `F6: replay of an accepted ${call.name}`).toBe('noop');
      } else if (detectable) {
        expect(outcome, `F6: conflicting ${call.name}`).toBe('refused');
      } else {
        expect(outcome, `F6: conflicting ${call.name}`).not.toBe('applied');
      }
    },
  };
}

function attempt(real: Real, op: SimpleOp): Attempt | undefined {
  if ('back' in op) return repeatAttempt(real, op.op, op.back);
  const call = freshCall(real.world, op);
  return firstAttempt(real, call, () => {
    if (op.op === 'fund') real.funded[op.period] = (real.funded[op.period] ?? 0n) + op.amount;
  });
}

/** Makes one step's calls (two of them together for `concurrent`), then checks every property. */
async function step(real: Real, op: Op): Promise<void> {
  const ops = op.op === 'concurrent' ? [op.first, op.second] : [op];
  const attempts = ops.flatMap((each) => attempt(real, each) ?? []);
  const settled = await Promise.allSettled(attempts.map((a) => a.run()));
  const outcomes = settled.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
  attempts.forEach((a, i) => a.settle(outcomes[i] ?? 'refused'));
  if (op.op === 'concurrent') outcomes.forEach((outcome) => count('concurrent', outcome));

  const before = real.state;
  const after = await snapshot(pool, real.world);
  real.state = after;
  if (!outcomes.includes('applied')) {
    expect(newRows(before, after), 'F6/F8: a replay or refusal wrote rows').toEqual([]);
  }
  await checkStep(real.world, before, after, real.funded);
}

/** How far a claim has got before the random commands start. */
const STAGES = ['none', 'open', 'reserved', 'held', 'paid', 'settled'] as const;
type Stage = (typeof STAGES)[number];

function prelude(stage: Stage, claim: number): SimpleOp[] {
  const event = (e: ClaimEvent): SimpleOp => ({ op: 'event', claim, event: e });
  const open: SimpleOp[] = [{ op: 'open', claim }];
  const reserved: SimpleOp[] = [
    ...open,
    { op: 'reserve', claim },
    event({ type: 'reserved' }),
    { op: 'terms', claim, id: 0, rate: 8_300n },
  ];
  const paid: SimpleOp[] = [
    ...reserved,
    { op: 'settle', claim },
    event({ type: 'partner_paid', receiptVerified: true }),
  ];
  const paths: Readonly<Record<Stage, SimpleOp[]>> = {
    none: [],
    open,
    reserved,
    held: [...reserved, event({ type: 'fx_hold' })],
    paid,
    settled: [...paid, { op: 'reconcile', claim }],
  };
  return paths[stage];
}

const claim = fc.nat(CLAIMS.length - 1);
const period = fc.nat(PERIODS - 1);
const id = fc.nat(1);
const rate = fc.constantFrom(8_300n, 8_400n);

const EVENTS: readonly ClaimEvent[] = [
  { type: 'reserved' },
  { type: 'reserve_refused' },
  { type: 'submit_unknown' },
  { type: 'partner_paid', receiptVerified: true },
  { type: 'partner_paid', receiptVerified: false },
  { type: 'partner_failed' },
  { type: 'fx_hold' },
  { type: 'reconfirmed' },
  { type: 'fx_declined' },
  { type: 'fx_hold_expired' },
  { type: 'partner_reversed' },
];

const weighted = (weight: number, arbitrary: fc.Arbitrary<SimpleOp>) => ({ weight, arbitrary });

const simpleOp: fc.Arbitrary<SimpleOp> = fc.oneof(
  weighted(
    3,
    fc.record({
      op: fc.constant('fund' as const),
      period,
      amount: fc.integer({ min: 1, max: 200 }).map(BigInt),
    }),
  ),
  weighted(2, fc.record({ op: fc.constant('open' as const), claim })),
  weighted(3, fc.record({ op: fc.constant('reserve' as const), claim })),
  weighted(3, fc.record({ op: fc.constant('settle' as const), claim })),
  weighted(3, fc.record({ op: fc.constant('release' as const), claim })),
  weighted(2, fc.record({ op: fc.constant('reconcile' as const), claim })),
  weighted(
    8,
    fc.record({ op: fc.constant('event' as const), claim, event: fc.constantFrom(...EVENTS) }),
  ),
  weighted(
    3,
    fc.record({
      op: fc.constant('event' as const),
      claim,
      event: fc.constantFrom<ClaimEvent>(
        { type: 'reconfirmed' },
        { type: 'fx_declined' },
        { type: 'fx_hold_expired' },
        { type: 'partner_failed' },
        { type: 'submit_unknown' },
        { type: 'reserve_refused' },
      ),
    }),
  ),
  weighted(
    5,
    fc.record({
      op: fc.constant('reverse' as const),
      claim,
      current: period,
      payout: id,
      reason: fc.constantFrom(...ADJUSTMENT_REASONS),
    }),
  ),
  weighted(
    4,
    fc.record({
      op: fc.constant('fxAdjust' as const),
      claim,
      payout: id,
      amount: fc.integer({ min: 1, max: 80 }).map(BigInt),
    }),
  ),
  weighted(2, fc.record({ op: fc.constant('terms' as const), claim, id, rate })),
  weighted(2, fc.record({ op: fc.constant('rate' as const), claim, id, rate })),
  weighted(2, fc.record({ op: fc.constant('quote' as const), claim, id, rate })),
  weighted(5, fc.record({ op: fc.constant('duplicate' as const), back: fc.nat(30) })),
  weighted(4, fc.record({ op: fc.constant('conflict' as const), back: fc.nat(30) })),
);

const anyOp: fc.Arbitrary<Op> = fc.oneof(
  { weight: 9, arbitrary: simpleOp },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant('concurrent' as const),
      first: simpleOp,
      second: simpleOp,
    }),
  },
);

const show = (op: Op): string =>
  JSON.stringify(op, (_, value: unknown) => (typeof value === 'bigint' ? `${value}n` : value));

/** The ledger itself is the model: the properties are read from its journal. */
class Step implements fc.AsyncCommand<object, Real> {
  constructor(private readonly op: Op) {}
  check(): boolean {
    return true;
  }
  async run(_model: object, real: Real): Promise<void> {
    await step(real, this.op);
  }
  toString(): string {
    return show(this.op);
  }
}

const start = fc.record({
  funds: fc.array(fc.integer({ min: 40, max: 250 }).map(BigInt), {
    minLength: PERIODS,
    maxLength: PERIODS,
  }),
  // `held` twice: the FX-hold exits and quotes are only reachable from a few states.
  stages: fc.array(fc.constantFrom<Stage>(...STAGES, 'held'), {
    minLength: CLAIMS.length,
    maxLength: CLAIMS.length,
  }),
});

const commands = fc.commands([anyOp.map((op) => new Step(op))], {
  maxCommands: MAX_COMMANDS,
  size: 'max',
});

async function setUp({ funds, stages }: { funds: bigint[]; stages: Stage[] }): Promise<Real> {
  const world = newWorld(ledger);
  const real: Real = {
    world,
    funded: Array.from({ length: PERIODS }, () => 0n),
    state: await snapshot(pool, world),
  };
  const ops: SimpleOp[] = [
    ...funds.map((amount, i): SimpleOp => ({ op: 'fund', period: i, amount })),
    ...stages.flatMap(prelude),
  ];
  for (const op of ops) await step(real, op);
  return real;
}

describe('ledger properties over random command sequences', () => {
  it(
    'F1-F8 hold after every step: at most one settle, balanced append-only journal, money conserved per claim and period, replays and refusals write nothing, status follows the lifecycle',
    async () => {
      expect.hasAssertions();
      await fc.assert(
        fc.asyncProperty(start, commands, async (from, cmds) => {
          const real = await setUp(from);
          await fc.asyncModelRun(() => ({ model: {}, real }), cmds);
        }),
        {
          numRuns: NUM_RUNS,
          seed: SEED,
          interruptAfterTimeLimit: SHRINK_LIMIT,
          markInterruptAsFailure: true,
        },
      );

      if (process.env['PROPERTY_STATS']) console.error(JSON.stringify(Object.fromEntries(stats)));
      // Not vacuous: each kind of call succeeded at least once, not only got refused.
      const kinds = [
        'fund open reserve settle release reconcile reverse fxAdjust terms rate quote concurrent',
        EVENTS.filter((e) => e.type !== 'partner_reversed')
          .map((e) => `event:${e.type}`)
          .join(' '),
      ]
        .join(' ')
        .split(' ');
      // Judged for the fixed seed only: another seed may miss a rare kind.
      const neverSucceeded = kinds.filter(
        (name) => !process.env['PROPERTY_SEED'] && (stats.get(name)?.applied ?? 0) === 0,
      );
      expect(neverSucceeded, 'calls that never succeeded').toEqual([]);
      expect(stats.get('duplicate')?.noop ?? 0).toBeGreaterThan(0);
      expect(stats.get('conflict')?.refused ?? 0).toBeGreaterThan(0);
    },
    TIMEOUT,
  );
});

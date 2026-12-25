import * as fc from 'fast-check';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ClaimEvent } from '../../src/domain/claim-lifecycle.js';
import { ADJUSTMENT_REASONS } from '../../src/domain/claims.js';
import { createPgLedger, createPgPool, migrate } from '../../src/index.js';
import { checkAttribution, checkStep, snapshot, type Snapshot } from '../support/command-checks.js';
import {
  CLAIMS,
  freshCall,
  newWorld,
  PERIODS,
  type Call,
  type Op,
  type Outcome,
  type SimpleOp,
  type World,
} from '../support/command-world.js';
import { databaseUrl } from '../support/db.js';

/**
 * F1-F8 (L1, L2, L4) after every step of random `fc.commands` sequences against the real ledger.
 * Some claims start part-way through their life (a random prefix of ordinary calls), so the random
 * part reaches reversals and FX records often enough. `PROPERTY_STATS=1` prints how often each call
 * of the random part succeeded.
 *
 * A failure prints `seed` and `path`, and `replayPath` in a comment after the commands. To replay:
 * PROPERTY_SEED=<seed> PROPERTY_PATH=<path> PROPERTY_REPLAY_PATH=<replayPath> pnpm test commands
 * (from packages/ledger).
 */

const SEED = Number(process.env['PROPERTY_SEED'] ?? 20_261_222);
const PATH = process.env['PROPERTY_PATH'];
const REPLAY_PATH = process.env['PROPERTY_REPLAY_PATH'];
const NUM_RUNS = 40;
const MAX_COMMANDS = 50;
const TIMEOUT = 130_000;
/** Below the test timeout, so a slow shrink still prints the best counterexample found. */
const SHRINK_LIMIT = 120_000;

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

/** Outcomes of the random part only; the prelude's calls are not counted. */
const stats = new Map<string, Record<Outcome, number>>();
const count = (real: Real, name: string, outcome: Outcome): void => {
  if (!real.random) return;
  const seen = stats.get(name) ?? { applied: 0, noop: 0, refused: 0 };
  seen[outcome] += 1;
  stats.set(name, seen);
};
/** Random-part reserves tried in a period whose `unused` was already below zero. */
let reservesBelowZero = 0;

interface Real {
  readonly world: World;
  /** Per period, what the accepted `fund` calls added up to. */
  readonly funded: bigint[];
  state: Snapshot;
  /** False while the prelude runs. */
  random: boolean;
}

/** One call to make in this step. */
interface Attempt {
  readonly call: Call;
  readonly body: string;
  readonly run: () => Promise<Outcome>;
  /** What the outcome is counted under. */
  readonly label: string;
}

const firstAttempt = (call: Call): Attempt => ({
  call,
  body: call.body,
  run: call.run,
  label: call.name,
});

/** A repeat of an earlier call, exactly or with another body under its identity. */
function repeatAttempt(
  real: Real,
  op: 'duplicate' | 'conflict',
  back: number,
): Attempt | undefined {
  const { history, applied } = real.world;
  const call = history[history.length - 1 - (back % Math.max(history.length, 1))];
  if (!call) return undefined;
  const accepted = call.identity !== undefined && applied.has(call.identity);
  if (op === 'duplicate') {
    const label = accepted ? op : `${op} of an unaccepted call`;
    return { call, body: call.body, run: call.run, label };
  }
  // A conflict needs something applied to conflict with, by this call or another of its identity.
  const { conflict, conflictBody } = call;
  if (!accepted || !conflict || conflictBody === undefined) return undefined;
  return { call, body: conflictBody, run: conflict, label: op };
}

/** A new call joins the history before it runs, so a concurrent repeat can pick it. */
function attempt(real: Real, op: SimpleOp): Attempt | undefined {
  if ('back' in op) return repeatAttempt(real, op.op, op.back);
  const call = freshCall(real.world, op);
  real.world.history.push(call);
  return firstAttempt(call);
}

/** F6: an identity is applied at most once ever, however its calls were timed. */
function markApplied(real: Real, { call, body }: Attempt): void {
  if (call.identity === undefined) return;
  expect([...real.world.applied.keys()], `F6: ${call.name} applied twice`).not.toContain(
    call.identity,
  );
  real.world.applied.set(call.identity, body);
  call.onApplied?.();
}

/**
 * F6 for a call that did not apply, judged against what was really applied under its identity:
 * nothing applied means it may only be refused (never "replayed"), the same body replays, another
 * body is refused. Events carry no identity, so a repeat may be absorbed or a new move.
 */
function judge(real: Real, { call, body }: Attempt, outcome: Outcome, after: Snapshot): void {
  if (call.identity === undefined || outcome === 'applied') return;
  const applied = real.world.applied.get(call.identity);
  if (
    applied === undefined ||
    (applied !== body && (call.conflictDetectable?.(after.rows) ?? true))
  ) {
    expect(outcome, `F6: ${call.name}, not what was applied`).toBe('refused');
  } else if (applied === body) {
    expect(outcome, `F6: replay of an applied ${call.name}`).toBe('noop');
  }
  // Else: another body the ledger kept no record of (see the OPEN DECISION in command-world).
}

function addFunds(real: Real, applied: readonly Call[]): void {
  for (const call of applied) {
    const expected = real.world.expected.get(call.identity ?? '');
    if (expected?.kind !== 'fund') continue;
    const period = real.world.scopes.indexOf(expected.scope);
    real.funded[period] = (real.funded[period] ?? 0n) + expected.amount;
  }
}

const triesReserveBelowZero = (real: Real, op: SimpleOp): boolean =>
  op.op === 'reserve' && (real.state.summaries[CLAIMS[op.claim]?.period ?? 0]?.unused ?? 0n) < 0n;

/** Makes one step's calls (two of them together for `concurrent`), then checks every property. */
async function step(real: Real, op: Op): Promise<void> {
  const ops = op.op === 'concurrent' ? [op.first, op.second] : [op];
  if (real.random) reservesBelowZero += ops.filter((o) => triesReserveBelowZero(real, o)).length;
  const attempts = ops.flatMap((each) => attempt(real, each) ?? []);
  const settled = await Promise.allSettled(attempts.map((a) => a.run()));
  const outcomes = settled.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
  const applied = attempts.filter((_, i) => outcomes[i] === 'applied');
  for (const each of applied) markApplied(real, each);
  attempts.forEach((a, i) => count(real, a.label, outcomes[i] ?? 'refused'));
  if (op.op === 'concurrent') {
    outcomes.forEach((outcome) => count(real, 'concurrent', outcome));
  }

  const before = real.state;
  const after = await snapshot(pool, real.world);
  real.state = after;
  attempts.forEach((a, i) => judge(real, a, outcomes[i] ?? 'refused', after));
  const calls = applied.map((a) => a.call);
  addFunds(real, calls);
  checkAttribution(before, after, calls);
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
  { type: 'ended_on_chain' },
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

/** A call raced against its own repeat: the second starts before the first has committed. */
const race = simpleOp.map((first): Op => ({
  op: 'concurrent',
  first,
  second: { op: 'duplicate', back: 0 },
}));

const anyOp: fc.Arbitrary<Op> = fc.oneof(
  { weight: 9, arbitrary: simpleOp },
  { weight: 1, arbitrary: race },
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
  ...(REPLAY_PATH === undefined ? {} : { replayPath: REPLAY_PATH }),
});

async function setUp({ funds, stages }: { funds: bigint[]; stages: Stage[] }): Promise<Real> {
  const world = newWorld(ledger);
  const real: Real = {
    world,
    funded: Array.from({ length: PERIODS }, () => 0n),
    state: await snapshot(pool, world),
    random: false,
  };
  const ops: SimpleOp[] = [
    ...funds.map((amount, i): SimpleOp => ({ op: 'fund', period: i, amount })),
    ...stages.flatMap(prelude),
  ];
  for (const op of ops) await step(real, op);
  real.random = true;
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
          ...(PATH === undefined ? {} : { path: PATH, endOnFailure: true }),
        },
      );

      if (process.env['PROPERTY_STATS']) {
        console.error(JSON.stringify({ reservesBelowZero, ...Object.fromEntries(stats) }));
      }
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
      if (process.env['PROPERTY_SEED'] !== undefined) return;
      expect(
        kinds.filter((name) => (stats.get(name)?.applied ?? 0) === 0),
        'calls that never succeeded in the random part',
      ).toEqual([]);
      expect(stats.get('duplicate')?.noop ?? 0).toBeGreaterThan(0);
      expect(stats.get('conflict')?.refused ?? 0).toBeGreaterThan(0);
      expect(reservesBelowZero, 'no reserve was tried with unused below zero').toBeGreaterThan(0);
    },
    TIMEOUT,
  );
});

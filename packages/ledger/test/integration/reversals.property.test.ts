import { randomUUID } from 'node:crypto';
import * as fc from 'fast-check';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ClaimEvent } from '../../src/domain/claim-lifecycle.js';
import { InvalidAmount, InvalidRequest, UnbalancedTransaction } from '../../src/domain/errors.js';
import { ACCOUNT_KINDS, type PeriodSummary } from '../../src/domain/journal.js';
import { createPgLedger, createPgPool, migrate } from '../../src/index.js';
import { databaseUrl } from '../support/db.js';
import { countOf } from '../support/raw.js';
import { reversalFixtures, valueOf } from '../support/reversal-fixtures.js';
import { inspect } from '../support/sql.js';

/**
 * P1-P3: a random sequence of ledger commands over 2 scopes and 3 claims, run against the real
 * Postgres, with an invariant checked after every step. fast-check prints the seed and the shrunk
 * command list when one fails (re-run with `{ seed, path }` from the message to replay it).
 * Small on purpose (CI): at most 20 steps and 20 runs per property.
 */

let pool: Pool;
let ledger: ReturnType<typeof createPgLedger>;
let fx: ReturnType<typeof reversalFixtures>;

beforeAll(async () => {
  pool = createPgPool(databaseUrl);
  await migrate(pool);
  ledger = createPgLedger(pool);
  fx = reversalFixtures(ledger);
});
afterAll(async () => {
  await pool.end();
});

const CLAIM_AMOUNTS = [123n, 77n, 45n] as const; // unequal, recognisable
const CLAIM_SCOPE = [0, 1, 0] as const; // claim i lives in scope CLAIM_SCOPE[i]
const START_CAP = 300n;
const MAX_STEPS = 20;
const NUM_RUNS = 20;

const EVENTS: readonly ClaimEvent[] = [
  { type: 'reserved' },
  { type: 'submit_unknown' },
  { type: 'partner_paid', receiptVerified: true },
  { type: 'partner_paid', receiptVerified: false },
  { type: 'partner_failed' },
  { type: 'reconciled' },
  { type: 'fx_hold' },
  { type: 'reconfirmed' },
];

type Command =
  | { readonly op: 'fund'; readonly scope: number; readonly amount: bigint }
  | { readonly op: 'reserve' | 'settle' | 'release' | 'pay'; readonly claim: number }
  | { readonly op: 'event'; readonly claim: number; readonly event: ClaimEvent }
  | {
      readonly op: 'reverse';
      readonly claim: number;
      readonly current: number;
      readonly payout: number;
    }
  | { readonly op: 'fx'; readonly claim: number; readonly amount: bigint; readonly payout: number }
  | {
      readonly op: 'generic';
      readonly scope: number;
      readonly debit: (typeof ACCOUNT_KINDS)[number];
      readonly credit: (typeof ACCOUNT_KINDS)[number];
      readonly amount: bigint;
      readonly fxKind: boolean;
    };

const claimIndex = fc.nat(2);
const scopeIndex = fc.nat(1);
const amountArb = (max: number) => fc.integer({ min: 1, max }).map(BigInt);

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant('fund' as const),
      scope: scopeIndex,
      amount: amountArb(400),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constantFrom('reserve' as const, 'settle' as const, 'release' as const),
      claim: claimIndex,
    }),
  },
  { weight: 3, arbitrary: fc.record({ op: fc.constant('pay' as const), claim: claimIndex }) },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant('event' as const),
      claim: claimIndex,
      event: fc.constantFrom(...EVENTS),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant('reverse' as const),
      claim: claimIndex,
      current: scopeIndex,
      payout: fc.nat(1),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant('fx' as const),
      claim: claimIndex,
      amount: amountArb(130),
      payout: fc.nat(1),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant('generic' as const),
      scope: scopeIndex,
      debit: fc.constantFrom(...ACCOUNT_KINDS),
      credit: fc.constantFrom(...ACCOUNT_KINDS),
      amount: amountArb(300),
      fxKind: fc.boolean(),
    }),
  },
);

/** The run's world: two period scopes with their cap funded, and three opened claims. */
async function newWorld() {
  const scopes = [await fx.fundedScope(START_CAP), await fx.fundedScope(START_CAP)] as const;
  const claims = await Promise.all(
    CLAIM_AMOUNTS.map((amount, i) => fx.openClaimIn(scopes[CLAIM_SCOPE[i] ?? 0], amount)),
  );
  return { scopes, claims };
}
type World = Awaited<ReturnType<typeof newWorld>>;

/** Malformed requests are a caller bug and throw; the generator may build them on purpose. */
const isCallerBug = (error: unknown): boolean =>
  error instanceof InvalidRequest ||
  error instanceof InvalidAmount ||
  error instanceof UnbalancedTransaction;

async function execute(world: World, command: Command): Promise<void> {
  const { scopes, claims } = world;
  const claimOf = (i: number) => {
    const claim = claims[i];
    if (!claim) throw new Error(`no claim ${i}`);
    return claim;
  };
  switch (command.op) {
    case 'fund':
      await ledger.fundAllowance({
        idempotencyKey: randomUUID(),
        scope: scopes[command.scope] ?? '',
        currency: 'USDC',
        amount: command.amount,
      });
      return;
    case 'reserve':
      await ledger.reserveClaim(claimOf(command.claim).posting());
      return;
    case 'settle':
      await ledger.settleClaim(claimOf(command.claim).posting());
      return;
    case 'release':
      await ledger.releaseClaim(claimOf(command.claim).posting());
      return;
    case 'pay': {
      const claim = claimOf(command.claim);
      await ledger.reserveClaim(claim.posting());
      await ledger.applyClaimEvent(claim.claimId, { type: 'reserved' });
      await ledger.settleClaim(claim.posting());
      await ledger.applyClaimEvent(claim.claimId, { type: 'partner_paid', receiptVerified: true });
      return;
    }
    case 'event':
      await ledger.applyClaimEvent(claimOf(command.claim).claimId, command.event);
      return;
    case 'reverse':
      await ledger.reverseClaim({
        claimId: claimOf(command.claim).claimId,
        partnerPayoutId: `payout-${command.payout}`,
        currentScope: scopes[command.current] ?? '',
        adjustmentReason: 'other',
      });
      return;
    case 'fx': {
      const claim = claimOf(command.claim);
      await ledger.recordFxAdjustment({
        claimId: claim.claimId,
        partnerPayoutId: `payout-${command.payout}`,
        amount: command.amount < claim.amount ? command.amount : claim.amount,
      });
      return;
    }
    case 'generic':
      await ledger.postTransaction({
        idempotencyKey: randomUUID(),
        kind: command.fxKind ? 'fx_adjustment' : 'generic',
        claimId: null,
        currency: 'USDC',
        entries: [
          {
            account: { scope: scopes[command.scope] ?? '', kind: command.debit },
            direction: 'debit',
            amount: command.amount,
          },
          {
            account: { scope: scopes[command.scope] ?? '', kind: command.credit },
            direction: 'credit',
            amount: command.amount,
          },
        ],
      });
      return;
  }
}

/** The scope index a command may put an `fx_adjustment` entry into, or undefined. */
function fxScopeOf(command: Command): number | undefined {
  if (command.op === 'fx') return CLAIM_SCOPE[command.claim];
  if (command.op !== 'generic') return undefined;
  const touchesFx =
    command.fxKind || command.debit === 'fx_adjustment' || command.credit === 'fx_adjustment';
  return touchesFx ? command.scope : undefined;
}

interface Step {
  readonly world: World;
  readonly previous: readonly PeriodSummary[];
  readonly current: readonly PeriodSummary[];
  /** Per scope: an fx adjustment may have been posted (so `unused` may legitimately be < 0). */
  readonly fxTouched: readonly boolean[];
}

/** Runs the commands one by one, handing each step's before and after summaries to `check`. */
async function simulate(commands: readonly Command[], check: (step: Step) => Promise<void>) {
  const world = await newWorld();
  const summaries = () => Promise.all(world.scopes.map((scope) => ledger.periodSummary(scope)));
  const fxTouched = [false, false];
  let previous = await summaries();
  for (const command of commands) {
    const touched = fxScopeOf(command);
    if (touched !== undefined) fxTouched[touched] = true;
    try {
      await execute(world, command);
    } catch (error) {
      if (!isCallerBug(error)) throw error;
    }
    const current = await summaries();
    await check({ world, previous, current, fxTouched: [...fxTouched] });
    previous = current;
  }
}

const sequences = fc.array(commandArb, { maxLength: MAX_STEPS });
const RUN = { numRuns: NUM_RUNS } as const;
const TIMEOUT = 120_000;

describe('reversal properties against Postgres', () => {
  it(
    'P1 `refunded` never decreases, in either scope, after any step',
    async () => {
      await fc.assert(
        fc.asyncProperty(sequences, (commands) =>
          simulate(commands, async ({ previous, current }) => {
            current.forEach((summary, i) => {
              expect(summary.refunded).toBeGreaterThanOrEqual(previous[i]?.refunded ?? 0n);
            });
          }),
        ),
        RUN,
      );
    },
    TIMEOUT,
  );

  it(
    'P2 `restored <= refunded` always, and without an fx adjustment `0 <= unused <= authorized`',
    async () => {
      await fc.assert(
        fc.asyncProperty(sequences, (commands) =>
          simulate(commands, async ({ current, fxTouched }) => {
            current.forEach((s, i) => {
              const fxMayHaveRun = fxTouched[i] === true;
              // `unused <= authorized` holds while every other account is non-negative; a raw
              // generic posting without a claim can credit `reserved` or `released` below zero.
              const othersNonNegative = s.reserved >= 0n && s.released >= 0n && s.refunded >= 0n;
              expect({
                summary: s,
                restoredWithinRefunded: s.restored <= s.refunded,
                unusedNotNegative: fxMayHaveRun || s.unused >= 0n,
                unusedWithinAuthorized:
                  fxMayHaveRun || !othersNonNegative || s.unused <= s.authorized,
              }).toMatchObject({
                restoredWithinRefunded: true,
                unusedNotNegative: true,
                unusedWithinAuthorized: true,
              });
            });
          }),
        ),
        RUN,
      );
    },
    TIMEOUT,
  );

  it(
    'P3 every transaction balances, a claim is refunded at most once and restored at most as often',
    async () => {
      await fc.assert(
        fc.asyncProperty(sequences, (commands) =>
          simulate(commands, async ({ world }) => {
            const { rows } = await pool.query(inspect.unbalancedTxns, [[...world.scopes]]);
            expect(rows).toEqual([]);
            for (const claim of world.claims) {
              const refunds = await countOf(pool, inspect.claimTxnRows, [claim.claimId, 'refund']);
              const restores = await countOf(pool, inspect.claimTxnRows, [
                claim.claimId,
                'restore',
              ]);
              expect(refunds).toBeLessThanOrEqual(1);
              expect(restores).toBeLessThanOrEqual(refunds);
            }
          }),
        ),
        RUN,
      );
    },
    TIMEOUT,
  );

  it('the generator reaches a reversal (so the properties are not vacuous)', async () => {
    const world = await newWorld();
    await execute(world, { op: 'pay', claim: 0 });
    await execute(world, { op: 'reverse', claim: 0, current: 0, payout: 0 });
    const [first] = await Promise.all(world.scopes.map((scope) => ledger.periodSummary(scope)));
    expect(first).toMatchObject({ refunded: CLAIM_AMOUNTS[0], restored: CLAIM_AMOUNTS[0] });
    expect(valueOf(await ledger.claimStatus(world.claims[0]?.claimId))).toMatchObject({
      status: { state: 'reversed' },
    });
  });
});

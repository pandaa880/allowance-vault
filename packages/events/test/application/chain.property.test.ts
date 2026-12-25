import * as fc from 'fast-check';
import { ClaimState } from '@allowance-vault/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { catchUp } from '../../src/application/catch-up.js';
import { sweep } from '../../src/application/sweep.js';
import { decodeEvents, type ChainTransaction } from '../../src/domain/chain-events.js';
import { PgEventStore } from '../../src/infrastructure/pg/pg-event-store.js';
import { crashPoint } from '../support/crash.js';
import { createTestDatabase, type TestDatabase } from '../support/database.js';
import { PROGRAM } from '../support/fake-chain.js';
import type { FakeVault } from '../support/fake-vault.js';
import { newWorld, trusted, type World } from '../support/world.js';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.drop();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const {
  Requested,
  Approved,
  Released,
  Rejected,
  Cancelled,
  Expired,
  PartnerConfirmed,
  PayoutFailed,
  Refunded,
} = ClaimState;

/** The claim `pick` chooses among those in one of these states. */
function claimIn(v: FakeVault, pick: number, states: ClaimState[]): bigint | undefined {
  const found = v.claims.flatMap((c, i) => (!c.closed && states.includes(c.state) ? [i] : []));
  const chosen = found[pick % Math.max(found.length, 1)];
  return chosen === undefined ? undefined : BigInt(chosen);
}

/** What applies to an existing claim, and in which states the program allows it. */
const ON_CLAIM: Record<string, [ClaimState[], (v: FakeVault, n: bigint) => unknown]> = {
  approve: [[Requested], (v, n) => v.approve(n)],
  reject: [[Requested], (v, n) => v.reject(n)],
  cancel: [[Requested, Approved], (v, n) => v.cancel(n)],
  capture: [[Approved], (v, n) => v.trackedFunds >= v.claim(n).amount && v.capture(n)],
  expire: [[Requested, Approved], (v, n) => v.expire(n)],
  fail: [[Released], (v, n) => v.fail(n)],
  confirm: [[Released], (v, n) => v.confirm(n)],
  refund: [[Released, PartnerConfirmed, PayoutFailed], (v, n) => v.refund(n)],
  close: [[Rejected, Cancelled, Expired, PartnerConfirmed, Refunded], (v, n) => v.close(n)],
};

const REQUESTS: Record<string, (v: FakeVault, amount: bigint) => Promise<bigint>> = {
  request: (v, amount) => v.request(amount),
  guarded: (v, amount) => v.requestGuarded(amount),
  wallet: (v, amount) => v.requestWallet(amount),
};

/** Does what the program would allow now. */
async function act(v: FakeVault, kind: string, pick: number): Promise<void> {
  const amount = BigInt(1 + (pick % 7));
  const onClaim = ON_CLAIM[kind];
  const request = REQUESTS[kind];
  if (onClaim !== undefined) {
    const [states, run] = onClaim;
    const number = claimIn(v, pick, states);
    if (number !== undefined) run(v, number);
  } else if (request !== undefined) {
    const pending = v.claims.some(
      (c) => !c.closed && (c.state === Requested || c.state === Approved),
    );
    if (!pending && v.trackedFunds >= amount) await request(v, amount);
  } else if (kind === 'fund') v.fund(amount);
  else if (kind === 'withdraw' && v.trackedFunds >= amount) v.withdraw(amount);
  else if (kind === 'tighten') v.change('RulesTightened');
  else if (kind === 'failed') v.chain.send([v.address], [[v.event('Funded')]], { err: 'Failed' });
  else v.note('LimitsQueued');
}

const action = fc.record({
  kind: fc.constantFrom(
    ...'fund withdraw request guarded wallet approve reject cancel expire capture confirm fail refund close tighten queue failed'.split(
      ' ',
    ),
  ),
  pick: fc.nat(20),
  sharesSlot: fc.boolean(),
});

const fault = fc.oneof(
  fc.constant({ kind: 'none' as const }),
  fc.record({ kind: fc.constant('crash' as const), at: fc.integer({ min: 1, max: 40 }) }),
  fc.record({ kind: fc.constant('node' as const), at: fc.integer({ min: 1, max: 12 }) }),
  fc.record({ kind: fc.constant('null' as const), at: fc.nat(30) }),
);

const step = fc.record({
  actions: fc.array(action, { maxLength: 4 }),
  read: fc.constantFrom('catchUp' as const, 'sweep' as const),
  fault,
});

type Fault = typeof fault extends fc.Arbitrary<infer T> ? T : never;

/** Reads once with one thing going wrong. Failing is allowed; being distrusted is not. */
async function readOnce(w: World, read: 'catchUp' | 'sweep', broken: Fault): Promise<void> {
  let deps = w.deps;
  if (broken.kind === 'crash') {
    const crash = crashPoint(broken.at);
    w.node.before = () => crash.step();
    deps = { ...deps, store: new PgEventStore(crash.wrap(db.pool)) };
  }
  if (broken.kind === 'node') {
    let calls = 0;
    w.node.before = () => {
      calls += 1;
      if (calls === broken.at) throw new Error('the node failed');
    };
  }
  const gone = broken.kind === 'null' ? w.chain.transactions[broken.at] : undefined;
  if (gone !== undefined) w.node.missing.add(gone.signature);
  let outcome: string | undefined;
  try {
    if (read === 'catchUp') await catchUp(deps, w.world.address);
    else ({ outcome } = await sweep(deps, w.world.address));
  } catch (error) {
    if (broken.kind === 'none') throw error;
  } finally {
    w.node.before = () => undefined;
    w.node.missing.clear();
  }
  // Whatever failed, the history was complete.
  if (outcome === 'untrusted') throw new Error('a complete history was distrusted');
}

/** What reading the whole chain once would give. */
function everything(w: World) {
  return w.chain.transactions.flatMap((tx) => {
    const read: ChainTransaction = {
      signature: tx.signature,
      slot: tx.slot,
      failed: tx.err !== null,
      inner: tx.inner.map((g) => ({ outerIndex: g.index, instructions: g.instructions })),
    };
    return decodeEvents(read, PROGRAM);
  });
}

describe('any history, read in any way', () => {
  it('ends the same as one complete read, and a complete history is never distrusted', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.array(step, { minLength: 1, maxLength: 6 }),
        async (pageSize, steps) => {
          const w = await newWorld(db.pool, pageSize);
          w.world.create();
          for (const { actions, read, fault: broken } of steps) {
            for (const { kind, pick, sharesSlot } of actions) {
              w.chain.sharesSlot = sharesSlot;
              await act(w.world, kind, pick);
            }
            const before = await trusted(w);
            await readOnce(w, read, broken);
            // Whatever failed, the history was complete.
            const lost = before === true && (await trusted(w)) !== true;
            expect(lost, 'a complete history was distrusted').toBe(false);
          }
          let result = await sweep(w.deps, w.world.address);
          while (result.outcome === 'busy') result = await sweep(w.deps, w.world.address);

          expect(result).toEqual({ outcome: 'trusted' });
          expect(await trusted(w)).toBe(true);
          expect(await w.store.events(w.world.address)).toEqual(everything(w));
          vi.unstubAllGlobals();
        },
      ),
      { numRuns: 40 },
    );
  }, 240_000);
});

describe('any work limit', () => {
  it('stores the same events as reading without one', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 1, max: 5 }),
        fc.array(fc.array(action, { maxLength: 6 }), { minLength: 1, maxLength: 4 }),
        async (pageSize, maxTransactions, batches) => {
          const w = await newWorld(db.pool, pageSize);
          const deps = { ...w.deps, config: { ...w.deps.config, maxTransactions } };
          w.world.create();
          for (const actions of batches) {
            for (const { kind, pick, sharesSlot } of actions) {
              w.chain.sharesSlot = sharesSlot;
              await act(w.world, kind, pick);
            }
            // One visit per batch, so that the backlog may grow.
            await catchUp(deps, w.world.address);
          }
          let visits = 0;
          while ((await catchUp(deps, w.world.address)) !== 'done') {
            expect((visits += 1), 'never done').toBeLessThan(100);
          }

          expect(await w.store.events(w.world.address)).toEqual(everything(w));
          vi.unstubAllGlobals();
        },
      ),
      { numRuns: 30 },
    );
  }, 240_000);
});

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { catchUp } from '../../src/application/catch-up.js';
import {
  CursorLostError,
  EventConflictError,
  EventDecodeError,
  NodeAnswerError,
} from '../../src/domain/errors.js';
import { sweep } from '../../src/application/sweep.js';
import { PgEventStore } from '../../src/infrastructure/pg/pg-event-store.js';
import { chainQueries } from '../../src/infrastructure/pg/queries.js';
import { crashPoint } from '../support/crash.js';
import { createTestDatabase, type TestDatabase } from '../support/database.js';
import { eventData, wrapEvent } from '../support/event-bytes.js';
import { PROGRAM } from '../support/fake-chain.js';
import { FakeVault } from '../support/fake-vault.js';
import { newAddress } from '../support/ids.js';
import { testQueries } from '../support/sql.js';
import { cursorOf, newWorld, storedNames, trusted, type World } from '../support/world.js';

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

const run = (w: World) => catchUp(w.deps, w.world.address);

/** Four transactions, one of them with two events: two pages of two. */
async function history(w: World) {
  w.world.create();
  w.world.fund(500n);
  const claim = await w.world.request(3n);
  w.world.capture(claim);
}
const HISTORY = ['AllowanceCreated', 'Funded', 'ClaimRequested', 'ClaimApproved', 'ClaimReleased'];

/** Runs to the end, again while a dead reader's lock is still being released. */
async function finish(w: World): Promise<void> {
  while ((await run(w)) === 'busy') await new Promise((done) => setImmediate(done));
}

describe('catching up', () => {
  it('stores everything once, in order, whatever step it dies at', async () => {
    let step = 1;
    for (; ; step += 1) {
      const w = await newWorld(db.pool);
      await history(w);
      const crash = crashPoint(step);
      w.node.before = () => crash.step();
      const dying = { ...w.deps, store: new PgEventStore(crash.wrap(db.pool)) };

      const died = await catchUp(dying, w.world.address).then(
        () => false,
        () => true,
      );
      if (!died) break;
      w.node.before = () => undefined;
      await finish(w);

      expect(await storedNames(w), `died at step ${step}`).toEqual(HISTORY);
    }
    expect(step).toBeGreaterThan(20);
  }, 120_000);

  it('skips nothing when transactions arrive while it pages', async () => {
    const w = await newWorld(db.pool);
    await history(w);
    let pages = 0;
    w.node.before = (call) => {
      if (call.method !== 'getSignaturesForAddress') return;
      pages += 1;
      if (pages === 2) {
        w.world.fund(1n);
        w.world.fund(2n);
      }
    };

    await run(w);
    await run(w);

    expect(await storedNames(w)).toEqual([...HISTORY, 'Funded', 'Funded']);
  });

  it('reads only what is new the next time', async () => {
    const w = await newWorld(db.pool);
    await history(w);
    await run(w);
    w.node.calls.length = 0;

    await run(w);

    expect(w.node.calls.map((call) => call.method)).toEqual(['getSignaturesForAddress']);
  });

  it.each([
    ['cannot be returned', (w: World, bad: string) => w.node.missing.add(bad)],
    [
      'is malformed',
      (w: World, bad: string) => {
        w.node.answer = (call, result) =>
          call.method === 'getTransaction' && call.params[0] === bad ? { slot: 1 } : result;
      },
    ],
  ])('stops at a listed transaction that %s', async (_name, breakIt) => {
    const w = await newWorld(db.pool);
    const first = w.world.create();
    const bad = w.world.fund(500n);
    w.world.fund(1n);
    breakIt(w, bad.signature);

    await expect(run(w)).rejects.toThrow(NodeAnswerError);

    expect(await storedNames(w)).toEqual(['AllowanceCreated']);
    expect((await cursorOf(w))?.signature).toBe(first.signature);
    w.node.missing.clear();
    w.node.answer = (_call, result) => result;
    await run(w);
    expect(await storedNames(w)).toEqual(['AllowanceCreated', 'Funded', 'Funded']);
  });

  it('stops when a later page lists nothing but what it already had', async () => {
    const w = await newWorld(db.pool);
    await history(w);
    let first: unknown;
    w.node.answer = (call, result) => {
      if (call.method !== 'getSignaturesForAddress') return result;
      first ??= result;
      return first;
    };

    await expect(run(w)).rejects.toThrow(NodeAnswerError);
    expect(await storedNames(w)).toEqual([]);
  });

  it('misses nothing in the slot it stopped in, whatever order the node lists it in', async () => {
    const w = await newWorld(db.pool);
    w.world.create();
    const first = w.world.fund(5n);
    const shared = (amount: bigint) => {
      w.world.trackedFunds += amount;
      const event = w.world.event('Funded');
      w.world.write();
      return w.chain.send([w.world.address], [[event]], { sameSlot: true });
    };
    shared(6n);
    await run(w);
    expect((await cursorOf(w))?.slot).toBe(first.slot);
    // One more in that slot, which the node lists as the oldest of the three.
    const late = shared(7n);
    w.chain.transactions.splice(1, 0, ...w.chain.transactions.splice(3, 1));
    expect(w.chain.transactions[1]).toBe(late);

    await run(w);

    expect(await storedNames(w)).toEqual(['AllowanceCreated', 'Funded', 'Funded', 'Funded']);
    expect(await sweep(w.deps, w.world.address)).toEqual({ outcome: 'trusted' });
  });

  it('passes a failed transaction that the node cannot return', async () => {
    const w = await newWorld(db.pool);
    w.world.create();
    const failed = w.chain.send([w.world.address], [], { err: 'UnsupportedVersion' });
    w.node.missing.add(failed.signature);
    w.world.fund(5n);

    await run(w);

    expect(await storedNames(w)).toEqual(['AllowanceCreated', 'Funded']);
  });

  it('stops when the node says both that a transaction succeeded and that it failed', async () => {
    const w = await newWorld(db.pool);
    const sent = w.world.create();
    w.node.answer = (call, result) => {
      if (call.method === 'getTransaction') sent.err = null;
      else sent.err = 'AccountNotFound';
      return result;
    };

    await expect(run(w)).rejects.toThrow(NodeAnswerError);

    expect(await cursorOf(w)).toBeNull();
  });

  it('ends the trust when another content comes under a key', async () => {
    const w = await newWorld(db.pool);
    await history(w);
    expect(await sweep(w.deps, w.world.address)).toEqual({ outcome: 'trusted' });
    const newest = w.chain.transactions.at(-1);
    if (newest === undefined) throw new Error('no history');
    newest.inner = [{ index: 0, instructions: [w.world.event('Funded')] }];

    const again = catchUp({ ...w.deps, store: forgetful(w.store) }, w.world.address);

    await expect(again).rejects.toThrow(EventConflictError);
    expect(await trusted(w)).toBe(false);
  });

  it('passes a failed transaction with no events', async () => {
    const w = await newWorld(db.pool);
    w.world.create();
    const failed = w.chain.send([w.world.address], [[w.world.event('Funded')]], {
      err: { InstructionError: [0, { Custom: 1 }] },
    });

    await run(w);

    expect(await storedNames(w)).toEqual(['AllowanceCreated']);
    expect((await cursorOf(w))?.signature).toBe(failed.signature);
  });

  it('stores no event that another program, an outer instruction or a log could fake', async () => {
    const w = await newWorld(db.pool);
    const data = w.world.event('Funded').data;
    const stranger = await FakeVault.open(w.chain);
    w.chain.send([w.world.address], [[{ programId: newAddress(), data }]]);
    w.chain.send([w.world.address], [[]], { outer: [{ programId: PROGRAM, data }] });
    w.chain.send([w.world.address], [[stranger.event('Funded')]]);
    w.node.answer = (call, result) =>
      call.method === 'getTransaction' && typeof result === 'object' && result !== null
        ? withLog(result, `Program data: ${Buffer.from(data).toString('base64')}`)
        : result;

    await run(w);

    expect(await storedNames(w)).toEqual([]);
    expect(await w.store.events(stranger.address)).toEqual([]);
    expect(await cursorOf(w)).not.toBeNull();
  });

  it.each([
    ['an unknown event', wrapEvent(new Uint8Array(40).fill(1))],
    ['trailing bytes', new Uint8Array([...eventData(newAddress(), newAddress(), 'Funded'), 1])],
  ])('stops at %s', async (_name, data) => {
    const w = await newWorld(db.pool);
    const first = w.world.create();
    w.chain.send([w.world.address], [[{ programId: PROGRAM, data }]]);
    w.world.fund(1n);

    await expect(run(w)).rejects.toThrow(EventDecodeError);

    expect(await storedNames(w)).toEqual(['AllowanceCreated']);
    expect((await cursorOf(w))?.signature).toBe(first.signature);
  });

  it('keys several events, instructions and loaded addresses rightly', async () => {
    const w = await newWorld(db.pool);
    const { world } = w;
    const both = w.chain.send(
      [world.address],
      [
        [world.event('ClaimRequested'), world.event('ClaimApproved')],
        [world.event('ClaimRequested'), world.event('ClaimReleased')],
      ],
      { loaded: [PROGRAM] },
    );

    await run(w);

    const events = await w.store.events(world.address);
    expect(events.map((e) => [e.body.name, e.key.outerIndex, e.key.innerIndex])).toEqual([
      ['ClaimRequested', 0, 0],
      ['ClaimApproved', 0, 1],
      ['ClaimRequested', 1, 0],
      ['ClaimReleased', 1, 1],
    ]);
    expect(events.every((e) => e.key.signature === both.signature)).toBe(true);
  });

  it('changes nothing on reading again, and refuses other content under a key', async () => {
    const w = await newWorld(db.pool);
    await history(w);
    await run(w);
    const stored = await w.store.events(w.world.address);
    const newest = w.chain.transactions.at(-1);
    if (newest === undefined) throw new Error('no history');
    // A fresh store forgets nothing; only the node is asked again.
    const again = { ...w.deps, store: forgetful(w.store) };

    await catchUp(again, w.world.address);
    expect(await w.store.events(w.world.address)).toEqual(stored);

    newest.inner = [{ index: 0, instructions: [w.world.event('Funded')] }];
    await expect(catchUp(again, w.world.address)).rejects.toThrow(EventConflictError);
    expect(await w.store.events(w.world.address)).toEqual(stored);
  });

  it('lets one of two readers work, and the other leave it alone', async () => {
    const w = await newWorld(db.pool);
    await history(w);
    const held = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    w.node.before = async (call) => {
      if (call.method !== 'getTransaction') return;
      reached.resolve();
      await held.promise;
    };

    const first = run(w);
    await reached.promise;
    const second = await run(w);
    held.resolve();

    expect(second).toBe('busy');
    expect(await first).toBe('done');
    expect(await storedNames(w)).toEqual(HISTORY);
  });

  it('keeps every event once when two readers start together', async () => {
    const w = await newWorld(db.pool);
    await history(w);

    await Promise.all([run(w), run(w)]);
    await finish(w);

    expect(await storedNames(w)).toEqual(HISTORY);
    expect((await cursorOf(w))?.slot).toBe(w.chain.slot);
  });

  it('stops and distrusts when the node no longer lists the cursor', async () => {
    const w = await newWorld(db.pool);
    await history(w);
    expect(await sweep(w.deps, w.world.address)).toEqual({ outcome: 'trusted' });
    const at = await cursorOf(w);
    const stored = await storedNames(w);
    w.node.hidden.add(at?.signature ?? '');
    w.world.fund(7n);

    await expect(run(w)).rejects.toThrow(CursorLostError);

    expect(await cursorOf(w)).toEqual(at);
    expect(await storedNames(w)).toEqual(stored);
    expect(await trusted(w)).toBe(false);
  });

  it('keeps the cursor when an older history is all the node has', async () => {
    const w = await newWorld(db.pool);
    await history(w);
    await run(w);
    const at = await cursorOf(w);
    for (const tx of w.chain.transactions.slice(2)) w.node.hidden.add(tx.signature);

    await catchUp({ ...w.deps, store: forgetful(w.store) }, w.world.address);

    expect(await cursorOf(w)).toEqual(at);
    await expect(db.pool.query(testQueries.moveCursorBack, [w.world.address])).rejects.toThrow(
      /cursor/,
    );
  });
});

function withLog(result: object, line: string): object {
  if (!('meta' in result) || typeof result.meta !== 'object') return result;
  return { ...result, meta: { ...result.meta, logMessages: [line] } };
}

/** The same store, whose sessions report no cursor: the whole history is read again. */
function forgetful(store: World['store']): World['deps']['store'] {
  return new Proxy(store, {
    get(target, property) {
      if (property !== 'withAllowance') {
        const value: unknown = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      const withAllowance: World['deps']['store']['withAllowance'] = (allowance, work) =>
        target.withAllowance(allowance, (session) =>
          work({ ...bound(session), cursor: async () => null }),
        );
      return withAllowance;
    },
  });
}

function bound(session: Parameters<Parameters<World['store']['withAllowance']>[1]>[0]) {
  return {
    cursor: () => session.cursor(),
    events: () => session.events(),
    commit: (...args: Parameters<typeof session.commit>) => session.commit(...args),
    setTrusted: (value: boolean) => session.setTrusted(value),
  };
}

const limited = (w: World, maxTransactions: number) => ({
  ...w.deps,
  config: { ...w.deps.config, maxTransactions },
});

/** Visits until nothing is left, and says how many it took. */
async function visits(w: World, maxTransactions: number): Promise<number> {
  for (let count = 1; count <= 50; count += 1) {
    if ((await catchUp(limited(w, maxTransactions), w.world.address)) === 'done') return count;
  }
  throw new Error('never done');
}

const fetched = (w: World) =>
  w.node.calls.filter((c) => c.method === 'getTransaction').map((c) => c.params[0]);

describe('the work limit', () => {
  it('handles the oldest first, goes on from the cursor, and reads nothing twice', async () => {
    const w = await newWorld(db.pool);
    await history(w);
    const sent = w.chain.transactions.map((tx) => tx.signature);

    expect(await catchUp(limited(w, 3), w.world.address)).toBe('more');
    expect(fetched(w)).toEqual(sent.slice(0, 3));
    expect((await cursorOf(w))?.signature).toBe(sent[2]);

    expect(await catchUp(limited(w, 3), w.world.address)).toBe('done');
    expect(fetched(w)).toEqual(sent);
    expect(await storedNames(w)).toEqual(HISTORY);
  });

  it('says done when exactly the limit was left', async () => {
    const w = await newWorld(db.pool);
    await history(w);

    expect(await catchUp(limited(w, 4), w.world.address)).toBe('done');
  });

  it('gets past a slot that holds more than the limit', async () => {
    const w = await newWorld(db.pool);
    w.world.create();
    w.chain.sharesSlot = true;
    for (let i = 1; i <= 4; i += 1) w.world.fund(1n);
    w.chain.sharesSlot = false;
    w.world.fund(1n);
    w.world.fund(1n);

    await visits(w, 1);

    expect(await storedNames(w)).toHaveLength(7);
    expect((await cursorOf(w))?.slot).toBe(w.chain.slot);
  });

  it('goes on from the cursor after a crash in the middle', async () => {
    const w = await newWorld(db.pool);
    await history(w);
    const sent = w.chain.transactions.map((tx) => tx.signature);
    await catchUp(limited(w, 2), w.world.address);
    w.node.before = (call) => {
      if (call.method === 'getTransaction' && call.params[0] === sent[3]) {
        throw new Error('crashed');
      }
    };
    await expect(catchUp(limited(w, 2), w.world.address)).rejects.toThrow('crashed');
    expect((await cursorOf(w))?.signature).toBe(sent[2]);
    w.node.before = () => undefined;
    w.node.calls.length = 0;

    await visits(w, 2);

    expect(fetched(w)).toEqual([sent[3]]);
    expect(await storedNames(w)).toEqual(HISTORY);
  });

  it('does not hold back a sweep', async () => {
    const w = await newWorld(db.pool);
    await history(w);

    expect(await sweep(limited(w, 1), w.world.address)).toEqual({ outcome: 'trusted' });
  });
});

describe('a distrust that cannot be written', () => {
  it('gives both errors', async () => {
    const w = await newWorld(db.pool);
    await history(w);
    await run(w);
    w.node.hidden.add((await cursorOf(w))?.signature ?? '');
    const failing = new PgEventStore({
      async connect() {
        const client = await db.pool.connect();
        return {
          async query(text: string, values?: unknown[]) {
            if (text === chainQueries.setTrusted) throw new Error('the database is gone');
            return client.query(text, values);
          },
          on: (event: 'error', listener: (error: Error) => void) => client.on(event, listener),
          off: (event: 'error', listener: (error: Error) => void) => client.off(event, listener),
          release: (destroy?: Error | boolean) => client.release(destroy),
        };
      },
    });

    const failure = await catchUp({ ...w.deps, store: failing }, w.world.address).catch(
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure).toMatchObject({
      errors: [{ name: 'CursorLostError' }, { message: 'the database is gone' }],
    });
  });
});

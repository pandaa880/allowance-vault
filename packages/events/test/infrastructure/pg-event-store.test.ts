import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ALLOWANCE_EVENT_NAMES, decodeEvents } from '../../src/domain/chain-events.js';
import { EventConflictError, NotTrackedError } from '../../src/domain/errors.js';
import { PgEventStore } from '../../src/infrastructure/pg/pg-event-store.js';
import { chainQueries } from '../../src/infrastructure/pg/queries.js';
import { createTestDatabase, type TestDatabase } from '../support/database.js';
import { eventData } from '../support/event-bytes.js';
import { PROGRAM } from '../support/fake-chain.js';
import { newAddress, newSignature } from '../support/ids.js';
import { testQueries } from '../support/sql.js';

let db: TestDatabase;
let store: PgEventStore;
beforeAll(async () => {
  db = await createTestDatabase();
  store = new PgEventStore(db.pool);
});
afterAll(async () => {
  await db.drop();
});

async function tracked() {
  const allowance = newAddress();
  await store.add(allowance);
  const signature = newSignature();
  const events = (name: 'Funded' | 'ClaimRequested', slot = 5n) =>
    decodeEvents(
      {
        signature,
        slot,
        failed: false,
        inner: [
          {
            outerIndex: 0,
            instructions: [{ programId: PROGRAM, data: eventData(allowance, allowance, name) }],
          },
        ],
      },
      PROGRAM,
    );
  const commit = (cursorSlot: bigint, list = events('Funded'), at = newSignature()) =>
    store.withAllowance(allowance, (session) =>
      session.commit({ signature: at, slot: cursorSlot }, list),
    );
  const cursor = async () =>
    (await store.allowances()).find((a) => a.address === allowance)?.cursor ?? null;
  return { allowance, events, commit, cursor };
}

/** A store whose connections fail the given statements, and what they ran and released. */
function failing(...broken: string[]) {
  const ran: string[] = [];
  const released: unknown[] = [];
  const flaky = new PgEventStore({
    async connect() {
      const client = await db.pool.connect();
      return {
        async query(text: string, values?: unknown[]) {
          ran.push(text);
          if (broken.includes(text)) throw new Error('no answer');
          return client.query(text, values);
        },
        on: (event: 'error', listener: (error: Error) => void) => client.on(event, listener),
        off: (event: 'error', listener: (error: Error) => void) => client.off(event, listener),
        release(destroy?: Error | boolean) {
          released.push(destroy);
          client.release(destroy);
        },
      };
    },
  });
  return { flaky, ran, released };
}

describe('the event store', () => {
  it('gives back what was stored, byte for byte, with the amounts as strings in the payload', async () => {
    const { allowance, events, commit } = await tracked();
    const stored = events('Funded', 18_446_744_073_709_551_615n);

    await commit(18_446_744_073_709_551_615n, stored);

    expect(await store.events(allowance)).toEqual(stored);
    const { rows } = await db.pool.query(testQueries.payloadByName, [allowance, 'Funded']);
    expect(rows).toEqual([
      {
        payload: expect.objectContaining({ amount: '10', trackedFunds: '10' }),
        slot: '18446744073709551615',
      },
    ]);
  });

  it('changes nothing for the same event again, and refuses other content under its key', async () => {
    const { allowance, events, commit, cursor } = await tracked();
    await commit(5n);
    const before = await cursor();

    await commit(5n, events('Funded'), before?.signature);
    await expect(commit(9n, events('ClaimRequested'))).rejects.toThrow(EventConflictError);
    await expect(commit(9n, events('Funded', 6n))).rejects.toThrow(EventConflictError);

    expect((await store.events(allowance)).map((e) => e.body.name)).toEqual(['Funded']);
    expect(await cursor()).toEqual(before);
  });

  it('never moves a cursor back, in the adapter or by hand', async () => {
    const { allowance, commit, cursor } = await tracked();
    await commit(9n);
    const at = await cursor();

    await commit(8n, []);

    expect(await cursor()).toEqual(at);
    await expect(db.pool.query(testQueries.moveCursorBack, [allowance])).rejects.toThrow(/cursor/);
    await expect(db.pool.query(testQueries.clearCursor, [allowance])).rejects.toThrow(/cursor/);
  });

  it('lets one holder at a time work on an allowance', async () => {
    const { allowance } = await tracked();
    const inner = await store.withAllowance(allowance, () =>
      store.withAllowance(allowance, async () => 'ran'),
    );

    expect(inner).toEqual({ busy: false, value: { busy: true } });
    expect(await store.withAllowance(allowance, async () => 'ran')).toEqual({
      busy: false,
      value: 'ran',
    });
  });

  it('drops a connection whose transaction it could not end', async () => {
    const { allowance, commit } = await tracked();
    await commit(5n);
    const released: unknown[] = [];
    const flaky = new PgEventStore({
      async connect() {
        const client = await db.pool.connect();
        return {
          async query(text: string, values?: unknown[]) {
            if (text === chainQueries.rollback) throw new Error('no answer');
            if (text === chainQueries.advanceCursor) throw new Error('interrupted');
            return client.query(text, values);
          },
          on: (event: 'error', listener: (error: Error) => void) => client.on(event, listener),
          off: (event: 'error', listener: (error: Error) => void) => client.off(event, listener),
          release(destroy?: Error | boolean) {
            released.push(destroy);
            client.release(destroy);
          },
        };
      },
    });

    const work = flaky.withAllowance(allowance, async (session) => {
      const through = { signature: newSignature(), slot: 6n };
      await expect(session.commit(through, [])).rejects.toThrow('interrupted');
      await session.setTrusted(true);
    });

    await expect(work).rejects.toThrow('did not end');
    expect(released).toEqual([true]);
    expect((await store.allowances()).find((a) => a.address === allowance)?.trusted).toBe(false);
  });

  it.each([
    ['start', [chainQueries.begin]],
    ['finish', [chainQueries.advanceCursor, chainQueries.rollback]],
  ])('uses a connection no more once a transaction did not %s', async (_name, broken) => {
    const { allowance } = await tracked();
    const { flaky, ran, released } = failing(...broken);
    const through = { signature: newSignature(), slot: 6n };

    await flaky.withAllowance(allowance, async (session) => {
      await expect(session.commit(through, [])).rejects.toThrow('no answer');
      const before = ran.length;
      for (const use of [
        () => session.cursor(),
        () => session.events(),
        () => session.commit(through, []),
        () => session.setTrusted(true),
      ]) {
        await expect(use()).rejects.toThrow('did not end');
      }
      expect(ran).toHaveLength(before);
    });

    expect(ran).not.toContain(chainQueries.unlock);
    expect(released).toEqual([true]);
  });

  it('gives no session for an allowance it does not track', async () => {
    await expect(store.withAllowance(newAddress(), async () => 'ran')).rejects.toThrow(
      NotTrackedError,
    );
  });

  it.each([testQueries.updateEvent, testQueries.deleteEvent, testQueries.truncateEvents])(
    'keeps events append-only: %s',
    async (attack) => {
      const { commit } = await tracked();
      await commit(5n);

      await expect(db.pool.query(attack)).rejects.toThrow(/append-only/);
    },
  );

  it('keeps the first genesis hash', async () => {
    const [first, second] = [newAddress(), newAddress()];
    await store.rememberGenesisHash(first);
    await store.rememberGenesisHash(second);

    expect(await store.genesisHash()).toBe(first);
    await expect(db.pool.query(testQueries.updateCluster)).rejects.toThrow(/append-only/);
  });

  it('accepts in the database exactly the names that belong to an allowance', async () => {
    const { rows } = await db.pool.query(testQueries.nameCheck);
    const listed = [...JSON.stringify(rows).matchAll(/'([A-Za-z]+)'/g)].map((m) => m[1]);

    expect(new Set(listed)).toEqual(new Set(ALLOWANCE_EVENT_NAMES));
    expect(listed).toHaveLength(ALLOWANCE_EVENT_NAMES.length);
  });
});

describe('claimEvents', () => {
  it('returns the events that name the claim, of any allowance, oldest first', async () => {
    const first = await tracked();
    const other = await tracked();
    const [wanted] = first.events('ClaimRequested', 7n);
    const claim = wanted && 'claim' in wanted.body.data ? wanted.body.data.claim : newAddress();
    // Another allowance's event that names the same claim, at an earlier slot.
    const theirs = decodeEvents(
      {
        signature: newSignature(),
        slot: 5n,
        failed: false,
        inner: [
          {
            outerIndex: 0,
            instructions: [
              { programId: PROGRAM, data: eventData(other.allowance, claim, 'ClaimRequested') },
            ],
          },
        ],
      },
      PROGRAM,
    );
    await first.commit(7n, first.events('ClaimRequested', 7n));
    await other.commit(5n, theirs);

    const found = await store.claimEvents(claim);

    expect(found.map((e) => [e.allowance, e.slot])).toEqual([
      [other.allowance, 5n],
      [first.allowance, 7n],
    ]);
    expect(await store.claimEvents(newAddress())).toEqual([]);
  });
});

import { setTimeout as delay } from 'node:timers/promises';
import { createPgPool, LockTimeout } from '@allowance-vault/ledger';
import type { PoolClient } from 'pg';
import { describe, expect, it } from 'vitest';
import { PgAgentStore } from '../../src/infrastructure/pg/pg-agent-store.js';
import { databaseUrl } from '../support/db.js';
import { attacks, inspect } from '../support/sql.js';
import {
  gate,
  insertProposal,
  newSender,
  rowsOf,
  untilWaitingForSender,
  useStore,
} from '../support/world.js';

const { pool, store } = useStore();

const member = {
  id: '00000000-0000-4000-8000-00000000000b',
  firstName: 'Priya',
  aliases: [],
  removed: false,
};

const emptyPolicy = {
  perPayoutLimit: 1n,
  perRecipientPeriodLimit: 1n,
  duplicateWindowMs: 1,
  rateTtlMs: 1,
  enabledRoutes: [],
  rate: null,
};

/** Holds the sender's lock, having written a member, until `release` is called. */
async function holdLock(senderId: string) {
  const entered = gate();
  const released = gate();
  const done = store.withSenderLock(senderId, async (tx) => {
    await tx.saveMember(member);
    entered.open();
    await released.opened;
  });
  await entered.opened;
  return {
    release: async () => {
      released.open();
      await done;
    },
  };
}

const level = async (db: Pick<PoolClient, 'query'>) =>
  (await db.query<{ level: string }>(inspect.isolation)).rows[0]?.level;

describe('the sender lock', () => {
  it('L1 the second unit of work reads only after the first commits', async () => {
    const senderId = newSender();
    const holder = await holdLock(senderId);
    let entered = false;
    const second = store.withSenderLock(senderId, (tx) => {
      entered = true;
      return tx.readSnapshot();
    });
    await untilWaitingForSender(pool, senderId, second);
    expect(entered).toBe(false);
    await holder.release();
    expect((await second).members).toMatchObject([{ firstName: 'Priya' }]);
  });

  it('L2 another sender is not blocked', async () => {
    const holder = await holdLock(newSender());
    const other = new PgAgentStore(pool, { lockTimeout: '500ms' });
    await expect(other.withSenderLock(newSender(), () => Promise.resolve('ran'))).resolves.toBe(
      'ran',
    );
    await holder.release();
  });

  const impatient = new PgAgentStore(pool, { lockTimeout: '200ms' });

  it('L3 a throwing unit of work writes nothing and releases the lock', async () => {
    const senderId = newSender();
    await expect(
      store.withSenderLock(senderId, async (tx) => {
        await insertProposal(tx);
        await tx.saveMember(member);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await rowsOf(pool, senderId)).toMatchObject({ proposals: 0, members: 0 });
    await expect(impatient.withSenderLock(senderId, () => Promise.resolve(1))).resolves.toBe(1);
  });

  it('L3 a failed statement that was swallowed is not reported as committed', async () => {
    let client: PoolClient | undefined;
    const spy = new PgAgentStore({
      connect: async () => (client = await pool.connect()),
    });
    const senderId = newSender();
    await expect(
      spy.withSenderLock(senderId, async (tx) => {
        await insertProposal(tx);
        await client?.query(attacks.failingStatement).catch(() => undefined);
      }),
    ).rejects.toThrow(/not committed/);
    expect(await rowsOf(pool, senderId)).toMatchObject({ proposals: 0 });
  });

  it('L4 runs READ COMMITTED even when the server default is higher', async () => {
    const url = new URL(databaseUrl);
    url.searchParams.set('options', '-c default_transaction_isolation=serializable');
    const strict = createPgPool(url.toString());
    try {
      let client: PoolClient | undefined;
      const spy = new PgAgentStore({
        connect: async () => (client = await strict.connect()),
      });
      expect(await level(strict)).toBe('serializable');
      const inside = await spy.withSenderLock(newSender(), async () => {
        if (!client) throw new Error('no client');
        return level(client);
      });
      expect(inside).toBe('read committed');
    } finally {
      await strict.end();
    }
  });

  it('L5 the snapshot time is read after the lock was granted', async () => {
    const senderId = newSender();
    const holder = await holdLock(senderId);
    const second = store.withSenderLock(senderId, (tx) => tx.readSnapshot());
    await untilWaitingForSender(pool, senderId, second);
    const { rows } = await pool.query<{ now: string }>(inspect.nowMs);
    // Past a millisecond tick, so a clock read taken before the wait cannot pass as equal.
    await delay(5);
    await holder.release();
    expect((await second).now).toBeGreaterThan(Number(rows[0]?.now));
  });

  it('L6 gives up after the lock timeout and writes nothing', async () => {
    const senderId = newSender();
    const holder = await holdLock(senderId);
    let ran = false;
    await expect(
      impatient.withSenderLock(senderId, async (tx) => {
        ran = true;
        await insertProposal(tx);
      }),
    ).rejects.toBeInstanceOf(LockTimeout);
    await holder.release();
    expect(ran).toBe(false);
    expect(await rowsOf(pool, senderId)).toMatchObject({ proposals: 0 });
  });

  it('M3 saves commit before a queued reader takes its snapshot', async () => {
    const senderId = newSender();
    const entered = gate();
    const released = gate();
    const writer = store.withSenderLock(senderId, async (tx) => {
      await tx.saveMember(member);
      await tx.savePolicy(emptyPolicy);
      entered.open();
      await released.opened;
    });
    await entered.opened;
    const reader = store.withSenderLock(senderId, (tx) => tx.readSnapshot());
    await untilWaitingForSender(pool, senderId, reader);
    released.open();
    await writer;
    expect(await reader).toMatchObject({
      members: [{ firstName: 'Priya' }],
      policy: { version: 1, policy: emptyPolicy },
    });
  });

  it('an option passed as undefined keeps its default', async () => {
    let client: PoolClient | undefined;
    const spy = new PgAgentStore(
      { connect: async () => (client = await pool.connect()) },
      { lockTimeout: undefined, statementTimeout: undefined },
    );
    const timeouts = await spy.withSenderLock(newSender(), async () => {
      if (!client) throw new Error('no client');
      return (await client.query(inspect.timeouts)).rows[0];
    });
    expect(timeouts).toEqual({ lock: '5s', statement: '15s' });
  });

  it.each([
    [
      'member',
      (tx: Parameters<Parameters<typeof store.withSenderLock>[1]>[0]) => tx.saveMember(member),
    ],
    [
      'policy',
      (tx: Parameters<Parameters<typeof store.withSenderLock>[1]>[0]) => tx.savePolicy(emptyPolicy),
    ],
  ])('M3 a %s write waits for the sender lock', async (_name, write) => {
    const senderId = newSender();
    const holder = await holdLock(senderId);
    await expect(
      impatient.withSenderLock(senderId, async (tx) => {
        await write(tx);
      }),
    ).rejects.toBeInstanceOf(LockTimeout);
    await holder.release();
    expect(await rowsOf(pool, senderId)).toMatchObject({ members: 1, policies: 0 });
  });
});

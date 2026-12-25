import { afterEach, describe, expect, it, vi } from 'vitest';
import { OLD_TRANSACTION_MIN_AGE_SLOTS } from '../../src/application/cluster.js';
import {
  DEFAULT_SETTINGS,
  readChain,
  type ReadChainDeps,
  type Report,
} from '../../src/application/read-chain.js';
import { sweep } from '../../src/application/sweep.js';
import { createTestDatabase, makeOlder, type TestDatabase } from '../support/database.js';
import { wrapEvent } from '../support/event-bytes.js';
import { PROGRAM } from '../support/fake-chain.js';
import { FakeVault } from '../support/fake-vault.js';
import { newWorld, storedNames, trusted, type World } from '../support/world.js';

const databases: TestDatabase[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(databases.splice(0).map((d) => d.drop()));
});

const SETTINGS = {
  pollMs: 1_000,
  sweepEveryMs: 10_000,
  maxBackoffMs: 8_000,
  staleAfterMs: 15 * 60_000,
};

async function setup() {
  const database = await createTestDatabase();
  databases.push(database);
  const w = await newWorld(database.pool);
  const old = w.chain.unrelated();
  w.chain.advance(OLD_TRANSACTION_MIN_AGE_SLOTS);
  w.world.create();
  w.world.fund(5n);
  return { w, old, pool: database.pool };
}

/** Runs rounds on a clock that only moves when the reader sleeps. */
async function rounds(
  w: World,
  old: string,
  count: number,
  onSleep: (round: number) => void | Promise<void> = () => undefined,
) {
  const stop = new AbortController();
  const slept: number[] = [];
  const reports: Report[] = [];
  let now = 0;
  const deps: ReadChainDeps = {
    ...w.deps,
    config: {
      ...w.deps.config,
      oldTransaction: w.chain.transactions.find((tx) => tx.signature === old)?.signature,
    },
    settings: SETTINGS,
    clock: {
      now: () => now,
      async sleep(milliseconds) {
        slept.push(milliseconds);
        now += milliseconds;
        await onSleep(slept.length);
        if (slept.length >= count) stop.abort();
      },
    },
    report: (report) => reports.push(report),
  };
  await readChain(deps, stop.signal);
  return { slept, reports, deps };
}

const calls = (w: World, method: string) => w.node.calls.filter((c) => c.method === method).length;

describe('reading the chain', () => {
  it('reads every tracked allowance, sweeps every so often, and stops when told', async () => {
    const { w, old } = await setup();

    const { slept } = await rounds(w, old.signature, 21);

    expect(slept).toEqual(Array<number>(21).fill(1_000));
    expect(await storedNames(w)).toEqual(['AllowanceCreated', 'Funded']);
    expect(await trusted(w)).toBe(true);
    // Sweeps at 0 s, 10 s and 20 s, each reading the accounts three times.
    expect(calls(w, 'getMultipleAccounts')).toBe(9);
  });

  it('goes on with the others when one allowance keeps failing, and backs that one off', async () => {
    const { w, old } = await setup();
    const bad = await FakeVault.open(w.chain);
    await w.store.add(bad.address);
    bad.create();
    w.chain.send([bad.address], [[{ programId: PROGRAM, data: wrapEvent([1, 2, 3]) }]]);

    const { reports } = await rounds(w, old.signature, 30, (round) => {
      if (round === 2) w.world.fund(1n);
    });

    expect(await storedNames(w)).toEqual(['AllowanceCreated', 'Funded', 'Funded']);
    const failed = reports.filter((r) => r.kind === 'failed');
    expect(failed.every((r) => r.allowance === bad.address)).toBe(true);
    // Tries at 0, 2, 6, 14 and 22 s: far fewer tries than the thirty rounds.
    expect(failed.length).toBe(5);
  });

  it('backs off while the node is down and carries on after', async () => {
    const { w, old } = await setup();
    let down = false;
    w.node.before = () => {
      if (down) throw new Error('the node is down');
    };

    const { slept, reports } = await rounds(w, old.signature, 8, (round) => {
      down = round < 5;
      if (round === 5) w.world.fund(1n);
    });

    expect(slept).toEqual([1_000, 2_000, 4_000, 8_000, 8_000, 1_000, 1_000, 1_000]);
    expect(reports.length).toBeGreaterThan(0);
    expect(await storedNames(w)).toEqual(['AllowanceCreated', 'Funded', 'Funded']);
  });

  it('reports an allowance it distrusts', async () => {
    const { w, old } = await setup();
    const [first, second] = w.chain.transactions.slice(-2);
    if (first === undefined || second === undefined) throw new Error('no history');
    w.node.hidden.add(second.signature);

    const { reports } = await rounds(w, old.signature, 1);

    expect(reports).toContainEqual(
      expect.objectContaining({ kind: 'untrusted', allowance: w.world.address }),
    );
  });

  it('sweeps at once, and only once, when the cursor is lost', async () => {
    const { w, old } = await setup();

    const { reports } = await rounds(w, old.signature, 8, (round) => {
      const newest = w.chain.transactions.at(-1);
      if (round === 2 && newest !== undefined) w.node.hidden.add(newest.signature);
    });

    // Noticed at 2 s and swept at 4 s, long before the next sweep is due at 10 s.
    const untrusted = reports.filter((r) => r.kind === 'untrusted');
    expect(untrusted).toHaveLength(1);
    expect(untrusted[0]?.differences).toContainEqual({ name: 'cursor_lost' });
    expect(await trusted(w)).toBe(false);
  });

  it('refuses to start on a node it cannot accept', async () => {
    const { w, old } = await setup();
    w.node.hidden.add(old.signature);

    await expect(rounds(w, old.signature, 1)).rejects.toThrow(
      expect.objectContaining({ name: 'NodeRefusedError' }),
    );
    expect(await storedNames(w)).toEqual([]);
  });

  it('stops for good when the node turns out to be of another cluster', async () => {
    const { w, old } = await setup();

    await expect(
      rounds(w, old.signature, 5, () => {
        w.node.genesis = w.world.other;
      }),
    ).rejects.toThrow(expect.objectContaining({ name: 'NodeRefusedError' }));
  });

  it('stops cleanly when told during the startup check', async () => {
    const { w, old } = await setup();
    const stop = new AbortController();
    w.node.before = () => stop.abort();

    await expect(
      readChain(
        {
          ...w.deps,
          config: { ...w.deps.config, oldTransaction: old.signature },
          settings: SETTINGS,
          clock: { now: () => 0, sleep: async () => undefined },
          report: () => undefined,
        },
        stop.signal,
      ),
    ).resolves.toBeUndefined();
  });

  it('stops in the middle of a round', async () => {
    const { w, old } = await setup();
    const stop = new AbortController();
    w.node.before = (call) => {
      if (call.method === 'getTransaction' && call.params[0] !== old.signature) stop.abort();
    };
    const reports: Report[] = [];

    await readChain(
      {
        ...w.deps,
        config: { ...w.deps.config, oldTransaction: old.signature },
        settings: SETTINGS,
        clock: { now: () => 0, sleep: async () => undefined },
        report: (report) => reports.push(report),
      },
      stop.signal,
    );

    expect(reports).toEqual([]);
  });
});

const stale = (reports: Report[]) => reports.filter((r) => r.kind === 'stale');
const LONG_AGO = 3_600;

/** Ways in which an allowance never gets to match. */
const NEVER_MATCHING: [string, (w: World) => void][] = [
  [
    'the account moves in every sweep',
    (w) => {
      w.node.before = (call) => {
        if (call.method === 'getSignaturesForAddress') w.world.fund(1n);
      };
    },
  ],
  [
    'the node fails from the first round on',
    (w) => {
      let asked = 0;
      w.node.before = (call) => {
        if (call.method === 'getGenesisHash' && (asked += 1) > 1) throw new Error('down');
      };
    },
  ],
  [
    'every sweep of it fails',
    (w) => {
      w.node.before = (call) => {
        if (call.method === 'getMultipleAccounts') throw new Error('down');
      };
    },
  ],
];

describe('an allowance that has not matched for long', () => {
  it.each(NEVER_MATCHING)('is reported once when %s', async (_name, breakIt) => {
    const { w, old, pool } = await setup();
    breakIt(w);

    const { reports } = await rounds(w, old.signature, 30, async (round) => {
      if (round === 3) await makeOlder(pool, w.world.address, LONG_AGO);
    });

    expect(stale(reports)).toEqual([
      { kind: 'stale', allowance: w.world.address, ageMs: expect.any(Number) },
    ]);
    expect(stale(reports)[0]?.ageMs).toBeGreaterThanOrEqual(LONG_AGO * 1_000);
  });

  it('is reported when another reader holds it in every round', async () => {
    const { w, old, pool } = await setup();
    await makeOlder(pool, w.world.address, LONG_AGO);

    const held = await w.store.withAllowance(w.world.address, () => rounds(w, old.signature, 5));

    if (held.busy) throw new Error('busy');
    expect(stale(held.value.reports)).toHaveLength(1);
  });

  it('is reported again after a match and a new silence', async () => {
    const { w, old, pool } = await setup();
    const seen: number[] = [];

    const { reports } = await rounds(w, old.signature, 8, async (round) => {
      if (round === 1 || round === 5) await makeOlder(pool, w.world.address, LONG_AGO);
      if (round === 3) await sweep(w.deps, w.world.address);
      seen.push(round);
    });

    expect(seen).toHaveLength(8);
    expect(stale(reports)).toHaveLength(2);
  });

  it('is not reported while it matches, or before the time is up', async () => {
    const { w, old, pool } = await setup();

    const { reports } = await rounds(w, old.signature, 30, async (round) => {
      // Longer than between sweeps, and still under the limit.
      if (round === 15) await makeOlder(pool, w.world.address, 14 * 60);
    });

    expect(stale(reports)).toEqual([]);
  });

  it('takes 15 minutes unless told otherwise', () => {
    expect(DEFAULT_SETTINGS.staleAfterMs).toBe(15 * 60_000);
  });
});

describe('a backlog on one allowance', () => {
  it('is read in parts, with the others in between and no wait', async () => {
    const { w, old } = await setup();
    const other = await FakeVault.open(w.chain);
    await w.store.add(other.address);
    other.create();
    const [spammed, quiet] = w.world.address < other.address ? [w.world, other] : [other, w.world];
    const spam: string[] = [];
    let readAtFirstWait: number | undefined;
    const fetched = () =>
      w.node.calls.filter(
        (c) => c.method === 'getTransaction' && spam.includes(String(c.params[0])),
      ).length;
    let quietAtFirstWait: string[] = [];

    const { slept } = await rounds(w, old.signature, 7, async (round) => {
      if (round === 1) {
        for (let i = 0; i < 1_000; i += 1) {
          spam.push(w.chain.send([spammed.address], [[]]).signature);
        }
        quiet.fund(1n);
      }
      if (round === 2) {
        readAtFirstWait = fetched();
        quietAtFirstWait = (await w.store.events(quiet.address)).map((e) => e.body.name);
      }
    });

    expect(readAtFirstWait).toBe(200);
    expect(quietAtFirstWait.at(-1)).toBe('Funded');
    expect(slept).toEqual([1_000, 0, 0, 0, 0, 1_000, 1_000]);
    expect(fetched()).toBe(1_000);
  }, 120_000);
});

describe('a sweep that ends in changed', () => {
  it('still reports what it found', async () => {
    const { w, old } = await setup();
    const newest = w.chain.transactions.at(-1);
    let fetches = 0;

    const { reports } = await rounds(w, old.signature, 6, (round) => {
      if (round !== 1 || newest === undefined) return;
      w.node.hidden.add(newest.signature);
      w.node.before = (call) => {
        if (call.method === 'getTransaction' && (fetches += 1) === 1) w.world.fund(1n);
      };
    });

    expect(reports).toContainEqual({
      kind: 'untrusted',
      allowance: w.world.address,
      differences: [{ name: 'cursor_lost' }],
    });
  });
});

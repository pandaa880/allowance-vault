import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { sweep } from '../../src/application/sweep.js';
import { ALLOWANCE_EVENT_NAMES, type EventName } from '../../src/domain/chain-events.js';
import { EventDecodeError, NodeAnswerError } from '../../src/domain/errors.js';
import {
  createTestDatabase,
  deleteEvents,
  makeOlder,
  type TestDatabase,
} from '../support/database.js';
import type { FakeVault } from '../support/fake-vault.js';
import {
  cursorOf,
  newWorld,
  storedNames,
  trackedOf,
  trusted,
  type World,
} from '../support/world.js';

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

const run = (w: World) => sweep(w.deps, w.world.address);

/** A history that ends with the event under test. */
type Scenario = (v: FakeVault) => unknown;

const funded: Scenario = (v) => {
  v.create();
  v.fund(500n);
};
const then =
  (next: (v: FakeVault) => unknown, base: Scenario = funded): Scenario =>
  async (v) => {
    await base(v);
    await next(v);
  };

const requested = then((v) => v.request(3n));
const guarded = then((v) => v.requestGuarded(200n));
const released = then((v) => v.capture(0n), requested);
const confirmed = then((v) => v.confirm(0n), released);
const rejected = then((v) => v.reject(0n), guarded);

/** Deleted while it is the newest thing of its sort, the sweep sees each of these. */
const NOTICED: Partial<Record<EventName, Scenario>> = {
  AllowanceCreated: funded,
  ClaimRequested: guarded,
  ClaimApproved: requested,
  ClaimReleased: released,
  ClaimRejected: rejected,
  ClaimCancelled: then((v) => v.cancel(0n), requested),
  ClaimExpired: then((v) => v.expire(0n), requested),
  ClaimRefunded: then((v) => v.refund(0n), released),
  ClaimClosed: then((v) => v.close(0n), rejected),
  PayoutConfirmed: confirmed,
  PayoutFailed: then((v) => v.fail(0n), released),
  Funded: funded,
  Withdrawn: then((v) => v.withdraw(10n)),
  RulesTightened: then((v) => v.change('RulesTightened')),
  TighteningUndone: then((v) => v.change('TighteningUndone')),
  LimitsApplied: then((v) => v.change('LimitsApplied')),
  GuardianApplied: then((v) => v.change('GuardianApplied')),
  GuardianLeft: then((v) => v.change('GuardianLeft')),
  WithdrawalWalletApplied: then((v) => v.change('WithdrawalWalletApplied')),
  RouteApplied: then((v) => v.change('RouteApplied')),
  RouteDisabled: then((v) => v.change('RouteDisabled')),
};

/** Nothing the sweep compares depends on these, so it never misses them. */
const NEVER_NOTICED = [
  'ChangeCancelled',
  'GuardianQueued',
  'GuardianResigning',
  'LimitsQueued',
  'RentWithdrawn',
  'ResignationCancelled',
  'RouteAdded',
  'RouteQueued',
  'WithdrawalWalletQueued',
] as const;

/** Removes the event, and the node's history of its transaction with it. */
async function lose(w: World, name: EventName): Promise<void> {
  const signatures = await deleteEvents(db.pool, w.world.address, name);
  expect(signatures).not.toEqual([]);
  for (const signature of signatures) w.node.hidden.add(signature);
}

async function read(scenario: Scenario): Promise<World> {
  const w = await newWorld(db.pool);
  await scenario(w.world);
  expect(await run(w)).toEqual({ outcome: 'trusted' });
  return w;
}

describe('the sweep', () => {
  it('has a case for every event of an allowance', () => {
    const covered = [...Object.keys(NOTICED), ...NEVER_NOTICED];

    expect(covered.toSorted()).toEqual(ALLOWANCE_EVENT_NAMES.toSorted());
  });

  it.each(Object.entries(NOTICED))(
    'notices a lost %s, and trusts again only once the node returns it',
    async (name, scenario) => {
      const lost = ALLOWANCE_EVENT_NAMES.find((known) => known === name);
      if (lost === undefined) throw new Error(name);
      const w = await read(then((v) => v.note('RentWithdrawn'), scenario));
      const complete = await storedNames(w);
      await lose(w, lost);

      const without = await run(w);

      expect(without.outcome).toBe('untrusted');
      expect(without).not.toMatchObject({
        differences: expect.arrayContaining([{ name: 'cursor_lost' }]),
      });
      expect(await trusted(w)).toBe(false);
      w.node.hidden.clear();
      expect(await run(w)).toEqual({ outcome: 'trusted' });
      expect(await trusted(w)).toBe(true);
      expect((await storedNames(w)).toSorted()).toEqual(complete.toSorted());
    },
  );

  it.each(NEVER_NOTICED)('cannot notice a lost %s', async (name) => {
    const w = await read(
      then(
        (v) => v.fund(1n),
        then((v) => v.note(name)),
      ),
    );
    await lose(w, name);

    expect(await run(w)).toEqual({ outcome: 'trusted' });
    expect(await storedNames(w)).not.toContain(name);
  });

  it.each([
    [
      'RulesTightened',
      then(
        (v) => v.request(3n),
        then((v) => v.change('RulesTightened')),
      ),
    ],
    ['ClaimApproved', released],
    ['ClaimReleased', then((v) => v.fund(1n), confirmed)],
    ['Funded', then((v) => v.fund(1n))],
  ] as const)('cannot notice a lost %s once something later covers it', async (name, scenario) => {
    const w = await newWorld(db.pool);
    await scenario(w.world);
    await run(w);
    const [oldest] = await deleteEvents(db.pool, w.world.address, name);
    expect(oldest).toBeDefined();

    expect(await run(w)).toEqual({ outcome: 'trusted' });
  });

  it('reads the whole history again on a difference, without moving the cursor back', async () => {
    const w = await read(released);
    await deleteEvents(db.pool, w.world.address, 'ClaimRequested');

    expect(await run(w)).toEqual({ outcome: 'trusted' });
    expect(await storedNames(w)).toContain('ClaimRequested');
  });

  it.each([
    ['ClaimRejected', rejected],
    ['ClaimCancelled', then((v) => v.cancel(0n), requested)],
    ['ClaimExpired', then((v) => v.expire(0n), requested)],
    ['ClaimRefunded', then((v) => v.refund(0n), released)],
    ['PayoutConfirmed', confirmed],
    ['ClaimRefunded', then((v) => v.refund(0n), confirmed)],
    ['ClaimReleased', then((v) => v.requestWallet(3n))],
  ] as const)(
    'notices a lost %s after the claim is closed and more was funded',
    async (name, scenario) => {
      const w = await read(
        then(
          (v) => v.fund(1n),
          then((v) => v.close(0n), scenario),
        ),
      );
      await lose(w, name);

      const result = await run(w);

      expect(result).toMatchObject({
        outcome: 'untrusted',
        differences: [{ name: 'closed_claim', number: 0n }],
      });
      w.node.hidden.clear();
      expect(await run(w)).toEqual({ outcome: 'trusted' });
    },
  );

  it('accepts a wallet claim closed as soon as it is paid', async () => {
    const w = await newWorld(db.pool);
    await then(
      (v) => v.close(0n),
      then((v) => v.requestWallet(3n)),
    )(w.world);

    expect(await run(w)).toEqual({ outcome: 'trusted' });
  });

  it('distrusts an allowance with an event it cannot read', async () => {
    const w = await read(requested);
    const event = w.world.event('Funded');
    w.world.emit([{ ...event, data: new Uint8Array([...event.data, 0]) }]);

    await expect(run(w)).rejects.toThrow(EventDecodeError);

    expect(await trusted(w)).toBe(false);
  });

  it('says what differs', async () => {
    const w = await read(funded);
    await lose(w, 'Funded');

    expect(await run(w)).toEqual({
      outcome: 'untrusted',
      differences: [{ name: 'cursor_lost' }, { name: 'tracked_funds', chain: 500n, events: [0n] }],
    });
  });

  it('settles on not trusted while the node does not list the cursor', async () => {
    const w = await read(then((v) => v.note('RentWithdrawn')));
    await lose(w, 'RentWithdrawn');
    const stuck = { outcome: 'untrusted', differences: [{ name: 'cursor_lost' }] };

    expect(await run(w)).toEqual(stuck);
    expect(await run(w)).toEqual(stuck);
    expect(await trusted(w)).toBe(false);
    w.world.fund(1n);
    expect(await run(w)).toEqual({ outcome: 'trusted' });
    expect(await run(w)).toEqual({ outcome: 'trusted' });
  });

  it('says what differed when the account then changes during the second reading', async () => {
    const w = await read(then((v) => v.fund(1n)));
    await lose(w, 'AllowanceCreated');
    let listings = 0;
    w.node.before = (call) => {
      if (call.method !== 'getSignaturesForAddress') return;
      const [, config] = call.params;
      const first = typeof config === 'object' && config !== null && !('before' in config);
      if (first) listings += 1;
      if (first && listings === 2) w.world.fund(1n);
    };

    expect(await run(w)).toEqual({
      outcome: 'changed',
      differences: [{ name: 'creation', events: 0 }],
    });
    expect(await trusted(w)).toBe(false);
  });

  it('leaves it distrusted when the second reading fails', async () => {
    const w = await read(funded);
    const [signature] = await deleteEvents(db.pool, w.world.address, 'Funded');
    if (signature === undefined) throw new Error('nothing deleted');
    w.node.missing.add(signature);

    await expect(run(w)).rejects.toThrow(NodeAnswerError);
    expect(await trusted(w)).toBe(false);
  });

  it.each(['getSignaturesForAddress', 'getTransaction'])(
    'raises no alarm when the account changes during a sweep (%s)',
    async (method) => {
      const w = await read(funded);
      w.world.fund(1n);
      let changed = false;
      w.node.before = (call) => {
        if (call.method !== method || changed) return;
        changed = true;
        w.world.fund(2n);
      };

      expect(await run(w)).toEqual({ outcome: 'changed', differences: [] });
      expect(await trusted(w)).toBe(true);
      expect(await run(w)).toEqual({ outcome: 'trusted' });
    },
  );

  it.each([
    ['is not there', (w: World) => w.chain.accounts.delete(w.world.address)],
    [
      'belongs to another program',
      (w: World) => {
        const found = w.chain.accounts.get(w.world.address);
        if (found !== undefined) found.owner = w.world.other;
      },
    ],
  ])('judges nothing when the allowance account %s', async (_name, spoil) => {
    const w = await read(funded);
    spoil(w);

    await expect(run(w)).rejects.toThrow(NodeAnswerError);
    expect(await trusted(w)).toBe(true);
  });

  it('reads a closed claim that holds a stranger’s lamports as closed', async () => {
    const w = await read(rejected);
    w.world.close(0n);
    const claim = w.world.claim(0n).address;
    w.chain.accounts.set(claim, {
      owner: (await import('../support/fake-vault.js')).SYSTEM_PROGRAM,
      data: new Uint8Array(),
    });

    expect(await run(w)).toEqual({ outcome: 'trusted' });
  });

  it('reads more claims than one request can name', async () => {
    const w = await newWorld(db.pool, 1000);
    w.world.create();
    w.world.fund(1_000n);
    for (let i = 0; i < 101; i += 1) await w.world.request(1n);

    expect(await run(w)).toEqual({ outcome: 'trusted' });
  });
});

describe('when the sweep last found them to agree', () => {
  it('is nothing until it does', async () => {
    const w = await newWorld(db.pool);

    expect(await trackedOf(w)).toMatchObject({ matchedAt: null, ageMs: null });
  });

  it('is noted by each sweep that does', async () => {
    const w = await read(funded);
    await makeOlder(db.pool, w.world.address, 3_600);
    const before = await trackedOf(w);
    expect(before.ageMs).toBeGreaterThanOrEqual(3_600_000);

    await run(w);

    const after = await trackedOf(w);
    expect(after.matchedAt).toBeGreaterThan(before.matchedAt ?? Infinity);
    expect(after.ageMs).toBeLessThan(60_000);
  });

  it('stays through a failed sweep, a changed one and distrust', async () => {
    const w = await read(funded);
    const { matchedAt } = await trackedOf(w);
    expect(matchedAt).not.toBeNull();

    w.node.before = () => {
      throw new Error('the node is down');
    };
    await expect(run(w)).rejects.toThrow('the node is down');
    expect((await trackedOf(w)).matchedAt).toBe(matchedAt);

    w.node.before = (call) => {
      if (call.method === 'getSignaturesForAddress') w.world.fund(1n);
    };
    expect((await run(w)).outcome).toBe('changed');
    expect((await trackedOf(w)).matchedAt).toBe(matchedAt);

    w.node.before = () => undefined;
    const event = w.world.event('Funded');
    w.world.emit([{ ...event, data: new Uint8Array([...event.data, 0]) }]);
    await expect(run(w)).rejects.toThrow(EventDecodeError);
    expect(await trackedOf(w)).toMatchObject({ matchedAt, trusted: false });
  });

  it('is aged by the database clock, not by ours', async () => {
    const w = await read(funded);
    vi.spyOn(Date, 'now').mockReturnValue(0);

    const { ageMs, matchedAt } = await trackedOf(w);

    vi.restoreAllMocks();
    expect(ageMs).toBeGreaterThanOrEqual(0);
    expect(ageMs).toBeLessThan(60_000);
    expect(Math.abs(Date.now() - (matchedAt ?? 0))).toBeLessThan(60_000);
  });
});

describe('a lost cursor', () => {
  const lost = { outcome: 'untrusted', differences: [{ name: 'cursor_lost' }] };

  it('stays lost when an older transaction of its slot is still listed', async () => {
    const w = await read(funded);
    w.world.note('RentWithdrawn');
    w.chain.sharesSlot = true;
    const newest = w.world.note('RouteAdded');
    w.chain.sharesSlot = false;
    expect(await run(w)).toEqual({ outcome: 'trusted' });
    expect((await cursorOf(w))?.signature).toBe(newest.signature);
    w.node.hidden.add(newest.signature);

    expect(await run(w)).toEqual(lost);
    expect((await cursorOf(w))?.signature).toBe(newest.signature);
    expect(await run(w)).toEqual(lost);
    expect(await trusted(w)).toBe(false);

    w.world.fund(1n);
    expect(await run(w)).toEqual({ outcome: 'trusted' });
  });

  it('is said also when the account then changes', async () => {
    const w = await read(then((v) => v.note('RentWithdrawn')));
    await lose(w, 'RentWithdrawn');
    let listings = 0;
    w.node.before = (call) => {
      if (call.method === 'getTransaction' && (listings += 1) === 1) w.world.fund(1n);
    };

    expect(await run(w)).toEqual({ outcome: 'changed', differences: [{ name: 'cursor_lost' }] });
    expect(listings).toBeGreaterThan(0);
    expect(await trusted(w)).toBe(false);
  });
});

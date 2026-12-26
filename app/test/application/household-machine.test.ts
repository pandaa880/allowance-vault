import { address } from '@solana/kit';
import { describe, expect, it, vi } from 'vitest';
import { createActor, SimulatedClock, waitFor } from 'xstate';

import { householdMachine, STEP_TIMEOUT_MS } from '../../src/application/household-machine';
import type { HouseholdStore } from '../../src/application/ports';
import type { Household } from '../../src/domain/household';

const household: Household = {
  sender: address('4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM'),
  family: address('8opHzTAnfzRpPEx21XtnrVTX28YQuCpAjcn1PczScKh'),
  guardian: address('CiDwVBFgWV9E5MvXWoLgnEgn2hK7rJikbvfWavzAQz3'),
};

const storeWith = (overrides: Partial<HouseholdStore> = {}): HouseholdStore => ({
  isSupported: () => Promise.resolve(true),
  open: () => Promise.resolve(undefined),
  create: () => Promise.resolve(household),
  ...overrides,
});

const started = (store: HouseholdStore) =>
  createActor(householdMachine, { input: { store } }).start();

const reaches = (actor: ReturnType<typeof started>, state: string) =>
  waitFor(actor, ({ value }) => value === state, { timeout: 1_000 });

const never = <T>() => Promise.withResolvers<T>().promise;

describe('household machine', () => {
  it('opens the household that is already on this device', async () => {
    const actor = started(storeWith({ open: () => Promise.resolve(household) }));
    expect((await reaches(actor, 'ready')).context.household).toEqual(household);
  });

  it('makes nothing until asked to', async () => {
    const create = vi.fn<HouseholdStore['create']>(() => Promise.resolve(household));
    const actor = started(storeWith({ create }));
    await reaches(actor, 'absent');
    expect(create).not.toHaveBeenCalled();

    actor.send({ type: 'create' });
    expect((await reaches(actor, 'ready')).context.household).toEqual(household);
    expect(create).toHaveBeenCalledOnce();
  });

  it('ignores a second create while the first one runs', async () => {
    const create = vi.fn<HouseholdStore['create']>(() => Promise.resolve(household));
    const actor = started(storeWith({ create }));
    await reaches(actor, 'absent');
    actor.send({ type: 'create' });
    actor.send({ type: 'create' });
    await reaches(actor, 'ready');
    expect(create).toHaveBeenCalledOnce();
  });

  it('never touches the database of a browser that cannot protect the keys', async () => {
    const open = vi.fn<HouseholdStore['open']>(() => Promise.resolve(undefined));
    const actor = started(storeWith({ isSupported: () => Promise.resolve(false), open }));
    await reaches(actor, 'unsupported');
    expect(open).not.toHaveBeenCalled();
  });

  it('reads again after a failed read, and does not make new keys', async () => {
    const open = vi
      .fn<HouseholdStore['open']>()
      .mockRejectedValueOnce(new Error('blocked'))
      .mockResolvedValue(household);
    const create = vi.fn<HouseholdStore['create']>(() => Promise.resolve(household));
    const actor = started(storeWith({ open, create }));
    await reaches(actor, 'openFailed');
    actor.send({ type: 'create' });
    actor.send({ type: 'retry' });
    await reaches(actor, 'ready');
    expect(create).not.toHaveBeenCalled();
  });

  it('can try again after the keys could not be saved', async () => {
    const create = vi
      .fn<HouseholdStore['create']>()
      .mockRejectedValueOnce(new Error('quota'))
      .mockResolvedValue(household);
    const actor = started(storeWith({ create }));
    await reaches(actor, 'absent');
    actor.send({ type: 'create' });
    expect((await reaches(actor, 'createFailed')).context.household).toBeUndefined();
    actor.send({ type: 'retry' });
    await reaches(actor, 'ready');
  });

  it('gives up on a database that never answers, and can try again', async () => {
    const clock = new SimulatedClock();
    const open = vi
      .fn<HouseholdStore['open']>()
      .mockImplementationOnce(() => never())
      .mockResolvedValue(undefined);
    const create = vi.fn<HouseholdStore['create']>(() => never());
    const store = storeWith({ open, create });
    const actor = createActor(householdMachine, { input: { store }, clock }).start();

    clock.increment(STEP_TIMEOUT_MS - 1);
    expect(actor.getSnapshot().value).toBe('opening');
    clock.increment(1);
    expect(actor.getSnapshot().value).toBe('openFailed');
    actor.send({ type: 'retry' });
    await reaches(actor, 'absent');

    actor.send({ type: 'create' });
    clock.increment(STEP_TIMEOUT_MS);
    expect(actor.getSnapshot().value).toBe('createFailed');
  });
});

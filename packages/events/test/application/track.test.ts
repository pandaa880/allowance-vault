import { findAllowanceAddress } from '@allowance-vault/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { track } from '../../src/application/track.js';
import { createTestDatabase, type TestDatabase } from '../support/database.js';
import { PROGRAM } from '../support/fake-chain.js';
import { GENESIS } from '../support/fake-node.js';
import { FakeVault } from '../support/fake-vault.js';
import { newAddress } from '../support/ids.js';
import { newWorld, type World } from '../support/world.js';

const databases: TestDatabase[] = [];
let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await Promise.all([db, ...databases].map((d) => d.drop()));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** A second allowance, not yet tracked. */
async function untracked(w: World, mint?: ReturnType<typeof newAddress>) {
  const [accepted] = w.deps.config.mints;
  return FakeVault.open(w.chain, mint ?? accepted);
}

const isTracked = async (w: World, address: string) =>
  (await w.store.allowances()).some((a) => a.address === address);

const refused = (reason: string) => expect.objectContaining({ name: 'TrackRefusedError', reason });

describe('tracking an allowance', () => {
  it('accepts one of ours, distrusted until a sweep, and may be repeated', async () => {
    const w = await newWorld(db.pool);
    const vault = await untracked(w);

    await track(w.deps, vault.address);
    await track(w.deps, vault.address);

    const found = (await w.store.allowances()).filter((a) => a.address === vault.address);
    expect(found).toEqual([
      {
        address: vault.address,
        cursor: null,
        trusted: false,
        matchedAt: null,
        ageMs: null,
        trackedAgeMs: expect.any(Number),
      },
    ]);
    expect(await w.store.genesisHash()).toBe(GENESIS);
  });

  it.each([
    ['missing_account', (w: World, v: FakeVault) => w.chain.accounts.delete(v.address)],
    [
      'foreign_owner',
      (w: World, v: FakeVault) =>
        w.chain.accounts.set(v.address, { owner: newAddress(), data: v.allowanceData() }),
    ],
    [
      'not_an_allowance',
      (w: World, v: FakeVault) => {
        const data = v.allowanceData();
        data[0] = 0;
        w.chain.accounts.set(v.address, { owner: PROGRAM, data });
      },
    ],
  ])('refuses with %s', async (reason, spoil) => {
    const w = await newWorld(db.pool);
    const vault = await untracked(w);
    spoil(w, vault);

    await expect(track(w.deps, vault.address)).rejects.toThrow(refused(reason));
    expect(await isTracked(w, vault.address)).toBe(false);
  });

  it('refuses an account at an address that does not derive from what it says', async () => {
    const w = await newWorld(db.pool);
    const vault = await untracked(w);
    const elsewhere = await findAllowanceAddress(newAddress(), 1n);
    w.chain.accounts.set(elsewhere, { owner: PROGRAM, data: vault.allowanceData() });

    await expect(track(w.deps, elsewhere)).rejects.toThrow(refused('wrong_address'));
    expect(await isTracked(w, elsewhere)).toBe(false);
  });

  it('refuses a mint we do not accept', async () => {
    const w = await newWorld(db.pool);
    const vault = await untracked(w, newAddress());

    await expect(track(w.deps, vault.address)).rejects.toThrow(refused('unknown_mint'));
  });

  it('refuses through a node of another cluster', async () => {
    const database = await createTestDatabase();
    databases.push(database);
    const w = await newWorld(database.pool);
    const vault = await untracked(w);
    w.node.genesis = newAddress();

    await expect(track(w.deps, vault.address)).rejects.toThrow(
      expect.objectContaining({ name: 'NodeRefusedError' }),
    );
    expect(await isTracked(w, vault.address)).toBe(false);
  });
});

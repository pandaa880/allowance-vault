// Everything a test of the reader needs, over one database.
import type { Pool } from 'pg';
import type { ReaderDeps } from '../../src/application/ports.js';
import { PgEventStore } from '../../src/infrastructure/pg/pg-event-store.js';
import { FakeChain } from './fake-chain.js';
import { FakeNode, GENESIS } from './fake-node.js';
import { FakeVault } from './fake-vault.js';
import { newAddress } from './ids.js';

export const MINT = newAddress();

export async function newWorld(pool: Pool, pageSize = 2) {
  const chain = new FakeChain();
  const world = await FakeVault.open(chain, MINT);
  const node = new FakeNode(chain);
  const rpc = node.connect();
  const store = new PgEventStore(pool);
  const deps: ReaderDeps = {
    rpc,
    store,
    config: { genesisHash: GENESIS, mints: new Set([MINT]), pageSize },
  };
  await store.add(world.address);
  return { chain, world, node, rpc, store, deps };
}

export type World = Awaited<ReturnType<typeof newWorld>>;

/** What a complete read of one allowance would store: `name` per event, in order. */
export const storedNames = async (w: World): Promise<string[]> =>
  (await w.store.events(w.world.address)).map((event) => event.body.name);

export const trusted = async (w: World): Promise<boolean | undefined> =>
  (await w.store.allowances()).find((a) => a.address === w.world.address)?.trusted;

export const trackedOf = async (w: World) => {
  const found = (await w.store.allowances()).find((a) => a.address === w.world.address);
  if (found === undefined) throw new Error('not tracked');
  return found;
};

export const cursorOf = async (w: World) =>
  (await w.store.allowances()).find((a) => a.address === w.world.address)?.cursor ?? null;

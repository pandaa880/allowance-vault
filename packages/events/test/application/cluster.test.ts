import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { catchUp } from '../../src/application/catch-up.js';
import { checkNode, OLD_TRANSACTION_MIN_AGE_SLOTS } from '../../src/application/cluster.js';
import type { ReaderDeps } from '../../src/application/ports.js';
import { createTestDatabase, type TestDatabase } from '../support/database.js';
import { GENESIS } from '../support/fake-node.js';
import { newAddress, newSignature } from '../support/ids.js';
import { newWorld, type World } from '../support/world.js';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
// Each case needs a database that has seen no cluster.
const own: TestDatabase[] = [];
async function fresh(): Promise<World> {
  const database = await createTestDatabase();
  own.push(database);
  return newWorld(database.pool);
}
afterAll(async () => {
  await Promise.all([db, ...own].map((d) => d.drop()));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const AGE = OLD_TRANSACTION_MIN_AGE_SLOTS;

function withOld(w: World) {
  const old = w.chain.unrelated();
  w.chain.advance(AGE);
  const deps: ReaderDeps = {
    ...w.deps,
    config: { ...w.deps.config, oldTransaction: old.signature },
  };
  return { old, deps };
}

const refused = (reason: string) => expect.objectContaining({ name: 'NodeRefusedError', reason });

describe('checking the node', () => {
  it('accepts the cluster, remembers it and keeps history', async () => {
    const w = await fresh();
    const { deps } = withOld(w);

    await checkNode(deps);

    expect(await w.store.genesisHash()).toBe(GENESIS);
  });

  it('refuses another cluster’s node and remembers nothing', async () => {
    const w = await fresh();
    const { deps } = withOld(w);
    w.node.genesis = newAddress();

    await expect(checkNode(deps)).rejects.toThrow(refused('wrong_genesis'));
    expect(await w.store.genesisHash()).toBeNull();
  });

  it('refuses a database of another cluster', async () => {
    const w = await fresh();
    const { deps } = withOld(w);
    await w.store.rememberGenesisHash(newAddress());

    await expect(checkNode(deps)).rejects.toThrow(refused('wrong_database'));
  });

  it.each([
    ['status', (w: World, old: string) => w.node.hidden.add(old)],
    [
      'transaction',
      (w: World) => {
        w.node.answer = (call, result) => (call.method === 'getTransaction' ? null : result);
      },
    ],
  ])('refuses a node that cannot return the old %s', async (_kind, lose) => {
    const w = await fresh();
    const { old, deps } = withOld(w);
    lose(w, old.signature);

    await expect(checkNode(deps)).rejects.toThrow(refused('history_missing'));
    expect(await w.store.genesisHash()).toBeNull();
  });

  it('refuses a transaction too young to show any history', async () => {
    const w = await fresh();
    const old = w.chain.unrelated();
    w.chain.advance(AGE - 1n);
    const deps = { ...w.deps, config: { ...w.deps.config, oldTransaction: old.signature } };

    await expect(checkNode(deps)).rejects.toThrow(refused('transaction_too_recent'));
  });

  it('refuses an empty database with no transaction to look for', async () => {
    const w = await fresh();

    await expect(checkNode(w.deps)).rejects.toThrow(refused('no_old_transaction'));
  });

  it('refuses a configured transaction the node has never seen', async () => {
    const w = await fresh();
    const deps = { ...w.deps, config: { ...w.deps.config, oldTransaction: newSignature() } };

    await expect(checkNode(deps)).rejects.toThrow(refused('history_missing'));
  });

  it('looks for the oldest stored transaction once that is old enough', async () => {
    const w = await fresh();
    const first = w.world.create();
    await catchUp(w.deps, w.world.address);
    // Young still: the configuration has to serve.
    await expect(checkNode(w.deps)).rejects.toThrow(refused('no_old_transaction'));
    const { old, deps } = withOld(w);
    w.node.hidden.add(old.signature);

    await checkNode(deps);
    await checkNode(w.deps);

    w.node.hidden.add(first.signature);
    await expect(checkNode(deps)).rejects.toThrow(refused('history_missing'));
  });
});

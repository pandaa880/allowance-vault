import { billerHash } from '@allowance-vault/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgDetailsStore } from '../../src/infrastructure/pg/pg-details-store.js';
import { createTestDatabase } from '../support/database.js';
import { testQueries } from '../support/sql.js';
import { newAddress } from '../support/history.js';

const DETAILS = 'upi:amma@okbank';
const salt = new Uint8Array(32).fill(0x5a);
const saltHex = '5a'.repeat(32);

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let store: PgDetailsStore;

beforeAll(async () => {
  database = await createTestDatabase();
  store = new PgDetailsStore(database.pool);
});
afterAll(async () => {
  await database.drop();
});

const row = (claimAddress: string = newAddress()) => ({
  claimAddress,
  details: DETAILS,
  salt,
  confirmedRate: '8469',
});

const thrownBy = async (work: Promise<unknown>): Promise<Error> => {
  const error: unknown = await work.then(
    () => undefined,
    (failure: unknown) => failure,
  );
  if (!(error instanceof Error)) throw new Error('nothing was thrown');
  return error;
};

/** Everything an error carries, as one text. */
const textOf = (error: Error): string =>
  [error.message, error.stack, String(error.cause), JSON.stringify(error)].join('\n');

describe('the details store', () => {
  it('computes the hash itself, and finds the row by it', async () => {
    const input = row();
    expect(await store.put(input)).toBe('stored');

    const found = await store.find(input.claimAddress, await billerHash(salt, DETAILS));
    expect(found).toEqual({ details: DETAILS, saltHex, confirmedRate: '8469' });
  });

  it('takes the same row twice', async () => {
    const input = row();
    await store.put(input);
    expect(await store.put(input)).toBe('same');
  });

  it('refuses another rate for the same key, and keeps the first', async () => {
    const input = row();
    await store.put(input);

    await expect(store.put({ ...input, confirmedRate: '9000' })).rejects.toMatchObject({
      reason: 'other_rate',
    });
    const found = await store.find(input.claimAddress, await billerHash(salt, DETAILS));
    expect(found?.confirmedRate).toBe('8469');
  });

  it('never returns another request`s payee for the same claim address', async () => {
    const mine = row();
    const theirs = { ...mine, details: 'upi:stranger@bank', salt: new Uint8Array(32).fill(1) };
    await store.put(mine);
    await store.put(theirs);

    const found = await store.find(mine.claimAddress, await billerHash(salt, DETAILS));
    expect(found?.details).toBe(DETAILS);
    const unknown = await billerHash(salt, 'upi:nobody@bank');
    expect(await store.find(mine.claimAddress, unknown)).toBeNull();
    expect(await store.find(newAddress(), await billerHash(salt, DETAILS))).toBeNull();
  });

  it('does not let a stored row be changed', async () => {
    await store.put(row());
    await expect(database.pool.query(testQueries.moveRate)).rejects.toThrow('never change');
  });

  it.each([
    ['a claim address that is none', { claimAddress: 'nope' }],
    ['a salt that is too short', { salt: new Uint8Array(31) }],
    ['a rate that is not an amount', { confirmedRate: '84.69' }],
    ['a rate the database cannot hold', { confirmedRate: '9223372036854775808' }],
    ['details that are too long', { details: DETAILS.repeat(100) }],
    ['details the database cannot hold', { details: `${DETAILS}\0` }],
  ])('refuses %s, saying nothing of the payee', async (_what, patch) => {
    const error = await thrownBy(store.put({ ...row(), ...patch }));

    expect(error).toMatchObject({ reason: 'invalid' });
    expect(textOf(error)).not.toContain('okbank');
    expect(textOf(error)).not.toContain(saltHex);
  });

  it.each([
    ['empty details', { details: '' }],
    ['a salt of another length', { salt: new Uint8Array(33) }],
  ])('refuses %s before asking the database', async (_what, patch) => {
    let asked = 0;
    const counting = new PgDetailsStore({
      query: () => {
        asked += 1;
        return Promise.reject(new Error('not reached'));
      },
    });

    await expect(counting.put({ ...row(), ...patch })).rejects.toMatchObject({ reason: 'invalid' });
    expect(asked).toBe(0);
  });

  it('passes nothing of the database`s own error on', async () => {
    const broken = new PgDetailsStore({
      query: () => Promise.reject(new Error(`Failing row contains (${DETAILS}, ${saltHex})`)),
    });

    for (const work of [() => broken.put(row()), () => broken.find(newAddress(), salt)]) {
      const error = await thrownBy(work());
      expect(error).toMatchObject({ reason: 'unavailable' });
      expect(textOf(error)).not.toContain('okbank');
      expect(textOf(error)).not.toContain(saltHex);
    }
  });
});

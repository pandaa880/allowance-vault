import type { HouseholdStore } from '../../application/ports';
import { createLinkableKey, createSenderKey, supportsDemoKeys } from './demo-keys';
import { householdOf, householdRecord, type HouseholdRecord } from './household-record';

const DATABASE = 'family-allowance';
const VERSION = 1;
const HOUSEHOLDS = 'households';

const settled = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.addEventListener('success', () => resolve(request.result));
    request.addEventListener('error', () => reject(request.error ?? new Error('request failed')));
  });

const committed = (transaction: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    const fail = () => reject(transaction.error ?? new Error('transaction aborted'));
    transaction.addEventListener('complete', () => resolve());
    transaction.addEventListener('abort', fail);
  });

function openDatabase(): Promise<IDBDatabase> {
  const request = indexedDB.open(DATABASE, VERSION);
  request.addEventListener('upgradeneeded', () => {
    request.result.createObjectStore(HOUSEHOLDS, { autoIncrement: true });
  });
  return settled(request);
}

/** Runs one transaction and resolves only once it is on disk. */
async function inTransaction<T>(
  mode: IDBTransactionMode,
  work: (households: IDBObjectStore) => Promise<T>,
): Promise<T> {
  const database = await openDatabase();
  try {
    const transaction = database.transaction(HOUSEHOLDS, mode, { durability: 'strict' });
    const [result] = await Promise.all([
      work(transaction.objectStore(HOUSEHOLDS)),
      committed(transaction),
    ]);
    return result;
  } finally {
    database.close();
  }
}

async function readFirst(households: IDBObjectStore): Promise<HouseholdRecord | undefined> {
  const [stored]: unknown[] = await settled(households.getAll(null, 1));
  return stored === undefined ? undefined : householdRecord.parse(stored);
}

async function newRecord(): Promise<HouseholdRecord> {
  const [sender, family, guardian] = await Promise.all([
    createSenderKey(),
    createLinkableKey(),
    createLinkableKey(),
  ]);
  return { version: 1, sender, family, guardian };
}

export const indexedDbHouseholdStore: HouseholdStore = {
  isSupported: supportsDemoKeys,

  async open() {
    const record = await inTransaction('readonly', readFirst);
    return record && householdOf(record);
  },

  async create() {
    // Made first: a transaction closes by itself while it waits for anything but the database.
    const fresh = await newRecord();
    const record = await inTransaction('readwrite', async (households) => {
      // A second tab may have got here first. Its keys may hold money, so they win.
      const existing = await readFirst(households);
      if (existing) return existing;
      await settled(households.add(fresh));
      return fresh;
    });
    return householdOf(record);
  },
};

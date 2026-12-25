import type { Address } from '@solana/kit';
import type {
  AllowanceSession,
  Cursor,
  EventStore,
  Held,
  TrackedAllowance,
} from '../../application/ports.js';
import type { ChainEvent } from '../../domain/chain-events.js';
import { EventConflictError, NotTrackedError } from '../../domain/errors.js';
import { toPayload } from './payload.js';
import { chainQueries } from './queries.js';
import { allowanceRows, clusterRows, cursorRows, eventRows, lockRows, toEvent } from './rows.js';

/** What is used of a `pg` pool. */
export interface DbClient {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
  on(event: 'error', listener: (error: Error) => void): unknown;
  off(event: 'error', listener: (error: Error) => void): unknown;
  release(destroy?: Error | boolean): void;
}

export interface DbPool {
  connect(): Promise<DbClient>;
}

/** The first key of the advisory lock on an allowance. */
const LOCK_NAMESPACE = 7266;

/** A lost connection shows in the next statement; unhandled, it would end the process. */
const ignore = (): void => undefined;

async function readEvents(client: DbClient, allowance: Address): Promise<ChainEvent[]> {
  const { rows } = await client.query(chainQueries.selectEvents, [allowance]);
  return eventRows.parse(rows).map(toEvent);
}

async function readAllowance(client: DbClient, allowance: Address): Promise<TrackedAllowance> {
  const { rows } = await client.query(chainQueries.selectAllowance, [allowance]);
  const [found] = allowanceRows.parse(rows);
  if (found === undefined) throw new NotTrackedError(`${allowance} is not tracked`);
  return found;
}

const sameContent = (a: ChainEvent, b: ChainEvent): boolean =>
  a.allowance === b.allowance && a.slot === b.slot && Buffer.from(a.bytes).equals(b.bytes);

async function insert(client: DbClient, event: ChainEvent): Promise<void> {
  const { signature, outerIndex, innerIndex } = event.key;
  const key = [signature, outerIndex, innerIndex];
  const { rows } = await client.query(chainQueries.insertEvent, [
    ...key,
    event.allowance,
    event.slot.toString(),
    event.body.name,
    Buffer.from(event.bytes),
    toPayload(event.body),
  ]);
  if (rows.length > 0) return;
  const [stored] = eventRows.parse((await client.query(chainQueries.selectEvent, key)).rows);
  if (stored === undefined || !sameContent(toEvent(stored), event)) {
    throw new EventConflictError(`another event is stored as ${key.join('/')}`);
  }
}

/** Set when a transaction could not be started or ended: the connection is not used again. */
interface Connection {
  readonly client: DbClient;
  unusable: boolean;
}

async function commit(
  connection: Connection,
  allowance: Address,
  through: Cursor,
  events: ReadonlyArray<ChainEvent>,
): Promise<void> {
  const { client } = connection;
  await client.query(chainQueries.begin).catch((error: unknown) => {
    // Whether a transaction is open is unknown.
    connection.unusable = true;
    throw error;
  });
  try {
    for (const event of events) await insert(client, event);
    const cursor = [allowance, through.signature, through.slot.toString()];
    await client.query(chainQueries.advanceCursor, cursor);
    await client.query(chainQueries.commit);
  } catch (error) {
    // Keep the original error. The server rolls back when the connection is dropped.
    await client.query(chainQueries.rollback).catch(() => {
      connection.unusable = true;
    });
    throw error;
  }
}

function session(connection: Connection, allowance: Address): AllowanceSession {
  const usable = (): DbClient => {
    if (connection.unusable)
      throw new Error('the connection has a transaction that did not end, or may not have begun');
    return connection.client;
  };
  return {
    cursor: async () => (await readAllowance(usable(), allowance)).cursor,
    events: async () => readEvents(usable(), allowance),
    async commit(through, events) {
      usable();
      await commit(connection, allowance, through, events);
    },
    async setTrusted(trusted) {
      await usable().query(chainQueries.setTrusted, [allowance, trusted]);
    },
  };
}

export class PgEventStore implements EventStore {
  readonly #pool: DbPool;

  /** `pool` needs direct connections: the lock of an allowance lives on one session. */
  constructor(pool: DbPool) {
    this.#pool = pool;
  }

  async #with<T>(work: (client: DbClient) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    client.on('error', ignore);
    try {
      return await work(client);
    } finally {
      client.off('error', ignore);
      client.release();
    }
  }

  #rows(text: string, values?: unknown[]): Promise<unknown[]> {
    return this.#with(async (client) => (await client.query(text, values)).rows);
  }

  async genesisHash(): Promise<string | null> {
    const [row] = clusterRows.parse(await this.#rows(chainQueries.selectCluster));
    return row?.genesis_hash ?? null;
  }

  async rememberGenesisHash(hash: string): Promise<string> {
    await this.#rows(chainQueries.insertCluster, [hash]);
    const kept = await this.genesisHash();
    if (kept === null) throw new Error('the genesis hash was not stored');
    return kept;
  }

  async add(allowance: Address): Promise<void> {
    await this.#rows(chainQueries.insertAllowance, [allowance]);
  }

  async allowances(): Promise<TrackedAllowance[]> {
    return allowanceRows.parse(await this.#rows(chainQueries.selectAllowances));
  }

  events(allowance: Address): Promise<ChainEvent[]> {
    return this.#with((client) => readEvents(client, allowance));
  }

  /** Every stored event that names the claim, whichever allowance it is of. */
  async claimEvents(claim: Address): Promise<ChainEvent[]> {
    const rows = await this.#rows(chainQueries.selectClaimEvents, [claim]);
    return eventRows.parse(rows).map(toEvent);
  }

  async oldestTransaction(): Promise<Cursor | null> {
    const [row] = cursorRows.parse(await this.#rows(chainQueries.oldestEvent));
    return row ?? null;
  }

  /**
   * The session lock is held on the connection that does every write, so a reader that loses it
   * can no longer write.
   */
  async withAllowance<T>(
    allowance: Address,
    work: (held: AllowanceSession) => Promise<T>,
  ): Promise<Held<T>> {
    const client = await this.#pool.connect();
    client.on('error', ignore);
    const lock = [LOCK_NAMESPACE, allowance];
    const connection: Connection = { client, unusable: false };
    let locked = false;
    // Until the answer is known the lock may be ours, so the connection must not be used again.
    let broken = true;
    try {
      const { rows } = await client.query(chainQueries.tryLock, lock);
      locked = lockRows.parse(rows)[0].done;
      broken = false;
      if (!locked) return { busy: true };
      await readAllowance(client, allowance);
      return { busy: false, value: await work(session(connection, allowance)) };
    } finally {
      // A connection that cannot unlock is dropped, which makes the server release the lock.
      if (locked && !connection.unusable) {
        broken = await client.query(chainQueries.unlock, lock).then(
          () => false,
          () => true,
        );
      }
      client.off('error', ignore);
      client.release(broken || connection.unusable);
    }
  }
}

// Payee details and the confirmed rate of a claim. Nothing of the payee or the salt may reach an
// error: a database error quotes the row it failed on, so none is passed on, not even as a cause.
import { billerHash } from '@allowance-vault/client';
import { parseRate } from '@allowance-vault/payout-workflow';
import { isAddress, type ReadonlyUint8Array } from '@solana/kit';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { DetailsStore, NewDetails, StoredDetails } from '../../application/ports.js';
import { vaultQueries } from './queries.js';

export class DetailsError extends Error {
  override readonly name = 'DetailsError';
  constructor(readonly reason: 'invalid' | 'other_rate' | 'unavailable') {
    super(`the claim details were not stored or read: ${reason}`);
  }
}

const MAX_DETAILS = 512;
const MAX_RATE = 9_223_372_036_854_775_807n;

const rows = z.array(
  z.object({ details: z.string(), salt: z.instanceof(Uint8Array), confirmed_rate: z.string() }),
);

/** Refused here, so that the database never has to quote a row. */
async function hashOf({ claimAddress, details, salt, confirmedRate }: NewDetails) {
  try {
    const rate = parseRate(confirmedRate);
    const usable =
      isAddress(claimAddress) && details.length <= MAX_DETAILS && !details.includes('\0');
    if (!usable || BigInt(rate) > MAX_RATE) throw new DetailsError('invalid');
    return await billerHash(salt, details);
  } catch {
    throw new DetailsError('invalid');
  }
}

export class PgDetailsStore implements DetailsStore {
  readonly #pool: Pick<Pool, 'query'>;

  constructor(pool: Pick<Pool, 'query'>) {
    this.#pool = pool;
  }

  async #query(text: string, values: unknown[]): Promise<unknown[]> {
    try {
      return (await this.#pool.query(text, values)).rows;
    } catch {
      throw new DetailsError('unavailable');
    }
  }

  async put(input: NewDetails): Promise<'stored' | 'same'> {
    const hash = Buffer.from(await hashOf(input));
    const { claimAddress, details, salt, confirmedRate } = input;
    const values = [claimAddress, hash, details, Buffer.from(salt), confirmedRate];
    const inserted = await this.#query(vaultQueries.insertDetails, values);
    if (inserted.length > 0) return 'stored';
    // Equal hashes mean equal details and salt, so only the rate can differ.
    const kept = await this.find(claimAddress, hash);
    // As amounts: the database writes a number its own way.
    if (kept === null || BigInt(kept.confirmedRate) !== BigInt(confirmedRate)) {
      throw new DetailsError('other_rate');
    }
    return 'same';
  }

  async find(claimAddress: string, hash: ReadonlyUint8Array): Promise<StoredDetails | null> {
    const found = await this.#query(vaultQueries.selectDetails, [claimAddress, Buffer.from(hash)]);
    const parsed = rows.safeParse(found);
    if (!parsed.success) throw new DetailsError('unavailable');
    const [row] = parsed.data;
    if (row === undefined) return null;
    const saltHex = Buffer.from(row.salt).toString('hex');
    return { details: row.details, saltHex, confirmedRate: row.confirmed_rate };
  }
}

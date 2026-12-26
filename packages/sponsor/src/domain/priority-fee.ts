import { COMPUTE_BUDGET_PROGRAM_ADDRESS } from '@allowance-vault/client';
import { getU32Decoder, getU64Decoder } from '@solana/kit';

import type { ReadInstruction } from './read-transaction.js';

const SET_UNIT_LIMIT = 2;
const SET_UNIT_PRICE = 3;
const MICRO_LAMPORTS = 1_000_000n;

/**
 * What the transaction pays on top of the signature fee, or `undefined` unless it sets one limit
 * and one price and nothing else. Without a limit the runtime picks its own, so the cost would
 * not be in the bytes.
 */
export function priorityFeeLamports(
  instructions: ReadonlyArray<ReadInstruction>,
): bigint | undefined {
  const budget = instructions.filter(({ program }) => program === COMPUTE_BUDGET_PROGRAM_ADDRESS);
  const limit = budget.find(({ data }) => data[0] === SET_UNIT_LIMIT && data.length === 5);
  const price = budget.find(({ data }) => data[0] === SET_UNIT_PRICE && data.length === 9);
  const hasOnlyThese = budget.length === 2 && budget.every(({ accounts }) => accounts.length === 0);
  if (!limit || !price || !hasOnlyThese) return undefined;
  const units = BigInt(getU32Decoder().decode(limit.data, 1));
  const microLamports = getU64Decoder().decode(price.data, 1);
  return (units * microLamports + MICRO_LAMPORTS - 1n) / MICRO_LAMPORTS;
}

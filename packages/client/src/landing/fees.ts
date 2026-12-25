// Integer arithmetic only: fees are money.
import { assertUnitLimit } from './compute-budget.js';

const MAX_COMPUTE_UNITS = 1_400_000n;
const MICRO_LAMPORTS_PER_LAMPORT = 1_000_000n;
const U64_MAX = 2n ** 64n - 1n;

const smallest = (first: bigint, ...rest: bigint[]) =>
  rest.reduce((least, value) => (value < least ? value : least), first);

const divideUp = (amount: bigint, by: bigint) => (amount + by - 1n) / by;

export function assertMargin(marginPercent: number): void {
  if (!Number.isSafeInteger(marginPercent) || marginPercent < 0) {
    throw new RangeError('the compute unit margin must be a whole percentage, zero or more');
  }
}

export function assertFeeCap(maxPriorityFeeLamports: bigint): void {
  if (maxPriorityFeeLamports < 0n) throw new RangeError('the priority fee cap cannot be negative');
}

/** The simulated units plus a margin, within what one transaction may use. */
export function computeUnitLimit(unitsConsumed: bigint, marginPercent: number): number {
  assertMargin(marginPercent);
  if (unitsConsumed <= 0n) throw new RangeError('a simulation must use some compute units');
  const withMargin = divideUp(unitsConsumed * BigInt(100 + marginPercent), 100n);
  return Number(smallest(withMargin, MAX_COMPUTE_UNITS));
}

/** What a price costs on top of the base fee, rounded up as the runtime does. */
export function priorityFeeLamports(microLamportsPerUnit: bigint, unitLimit: number): bigint {
  return divideUp(microLamportsPerUnit * BigInt(unitLimit), MICRO_LAMPORTS_PER_LAMPORT);
}

/** The upper quartile of the recent fees, cut so the whole priority fee stays within the cap. */
export function unitPrice(
  recentFees: ReadonlyArray<bigint>,
  unitLimit: number,
  maxPriorityFeeLamports: bigint,
): bigint {
  assertFeeCap(maxPriorityFeeLamports);
  assertUnitLimit(unitLimit);
  if (unitLimit === 0) throw new RangeError('a priced transaction needs compute units');
  if (recentFees.some((fee) => fee < 0n)) throw new RangeError('a recent fee cannot be negative');
  const sorted = recentFees.toSorted((a, b) => (a < b ? -1 : Number(a > b)));
  const recent = sorted[Math.floor(((sorted.length - 1) * 3) / 4)] ?? 0n;
  // Rounding down here keeps the rounded-up fee at or below the cap.
  const affordable = (maxPriorityFeeLamports * MICRO_LAMPORTS_PER_LAMPORT) / BigInt(unitLimit);
  return smallest(recent, affordable, U64_MAX);
}

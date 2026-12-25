// The two compute budget instructions: a one-byte tag and one little-endian integer.
import {
  address,
  getStructEncoder,
  getU32Encoder,
  getU64Encoder,
  getU8Encoder,
  type Instruction,
  type InstructionWithData,
  type ReadonlyUint8Array,
} from '@solana/kit';

export const COMPUTE_BUDGET_PROGRAM_ADDRESS = address(
  'ComputeBudget111111111111111111111111111111',
);

const SET_UNIT_LIMIT = 2;
const SET_UNIT_PRICE = 3;

export type ComputeBudgetInstruction = Instruction & InstructionWithData<ReadonlyUint8Array>;

const instruction = (data: ReadonlyUint8Array): ComputeBudgetInstruction => ({
  programAddress: COMPUTE_BUDGET_PROGRAM_ADDRESS,
  data,
});

/** The codec refuses what is out of range, but not a fraction. */
export function assertUnitLimit(units: number): void {
  if (!Number.isInteger(units) || units < 0 || units > 0xffff_ffff) {
    throw new RangeError('a compute unit limit is a whole number in the u32 range');
  }
}

export function getComputeUnitLimitInstruction(units: number): ComputeBudgetInstruction {
  assertUnitLimit(units);
  const encoder = getStructEncoder([
    ['tag', getU8Encoder()],
    ['units', getU32Encoder()],
  ]);
  return instruction(encoder.encode({ tag: SET_UNIT_LIMIT, units }));
}

export function getComputeUnitPriceInstruction(microLamports: bigint): ComputeBudgetInstruction {
  const encoder = getStructEncoder([
    ['tag', getU8Encoder()],
    ['microLamports', getU64Encoder()],
  ]);
  return instruction(encoder.encode({ tag: SET_UNIT_PRICE, microLamports }));
}

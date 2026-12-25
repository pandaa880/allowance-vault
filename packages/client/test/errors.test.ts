import { address, getSolanaErrorFromTransactionError } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import { decodeTransactionFailure } from '../src/errors.js';
import { ALLOWANCE_VAULT_PROGRAM_ADDRESS } from '../src/generated/index.js';

const OTHER = address('ComputeBudget111111111111111111111111111111');
const PROGRAMS = [OTHER, ALLOWANCE_VAULT_PROGRAM_ADDRESS];
const custom = (index: number | bigint, code: number | bigint) => ({
  InstructionError: [index, { Custom: code }],
});

const capExceeded = {
  kind: 'program',
  code: 6033,
  name: 'CapExceeded',
  message: 'The amount is above what is left of the cap',
  instructionIndex: 1,
};

describe('decoding a failed transaction', () => {
  it('names the program error, from numbers or bigints', () => {
    expect(decodeTransactionFailure(custom(1, 6033), PROGRAMS)).toEqual(capExceeded);
    expect(decodeTransactionFailure(custom(1n, 6033n), PROGRAMS)).toEqual(capExceeded);
  });

  it('names it from the error a refused send throws', () => {
    const thrown = getSolanaErrorFromTransactionError(custom(1, 6033));

    expect(decodeTransactionFailure(thrown, PROGRAMS)).toEqual(capExceeded);
  });

  it.each([
    ['another program refused', custom(0, 6033)],
    ['the code is not one of ours', custom(1, 1)],
    ['the instruction does not exist', custom(9, 6033)],
    ['the instruction error is not custom', { InstructionError: [1, 'InvalidArgument'] }],
    ['the error is not about an instruction', 'BlockhashNotFound'],
    ['the error has large numbers', { InsufficientFundsForRent: { account_index: 1n } }],
    ['there is no error to read', undefined],
  ])('says it does not know when %s', (_why, error) => {
    expect(decodeTransactionFailure(error, PROGRAMS)).toMatchObject({ kind: 'unknown' });
  });

  it('keeps what it could not decode', () => {
    expect(decodeTransactionFailure('BlockhashNotFound', PROGRAMS)).toEqual({
      kind: 'unknown',
      detail: '"BlockhashNotFound"',
    });
  });
});
